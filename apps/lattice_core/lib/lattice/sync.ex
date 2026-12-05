defmodule Lattice.Sync do
  @moduledoc """
  Frontier-diff exchange between two logs of the same Replica.

  `reconcile/2` computes the ops each side is missing and transfers them in causal
  (topological) order, applying each through `Lattice.Log.accept/2` — the same
  path live delivery uses. It is:

    * **integrity-checked**: tampered ops fail signature verification and are
      quarantined on receipt (behavior 4);
    * **dependency-safe**: an op whose deps have not yet arrived is buffered and
      retried (so any dep-respecting delivery order converges);
    * **idempotent**: re-syncing, or syncing already-known ops, inserts nothing
      (behavior 3).

  At POC scale the "diff" ships the set of ids each side is missing. A production
  carrier would negotiate recursively from frontiers (Beelay-style); see
  `docs/path_to_real.md`. The observable contract — converge to identical op sets,
  idempotently — is unchanged by that optimization.
  """

  alias Lattice.{Authority, Dag, Log, Op}
  alias Lattice.Sync.Shape

  @typedoc """
  What one delivery did, from the receiving log's point of view.

  Rejections come in three classes that must not be conflated:

    * `rejected` — unlogged: the op was refused outright (e.g. `:wrong_replica`) and is
      not stored anywhere.
    * `quarantined` — structural: the op failed its content-hash or signature check
      (`:bad_signature`, `:already_quarantined`) and is kept in the log's structural
      quarantine as local evidence, never in its ops. This includes tampered bytes sent
      under an id the log already holds.
    * `semantic_quarantined` / `semantic_released` — authority verdicts from
      `Lattice.Authority.analyze/2`: valid, logged, replicated ops that the judge
      excludes from reduction. Computed only when `deliver/3` is given `semantic:
      module`, otherwise `nil` (not computed). They are the ids whose verdict this
      delivery changed (newly quarantined, or no longer quarantined), because a
      received op can reclassify an op that was already held. Like any
      `Lattice.Verdict`, they hold as of `frontier_after` only.

  `accepted` lists newly stored ids, `duplicate` lists ids received that the log
  already held with matching content, and `pending` lists ids still waiting on missing
  dependencies after the retry loop. `frontier_before` and `frontier_after` are the
  sorted frontiers (`Lattice.Log.frontier/1`) of the receiving log around the delivery.
  """
  @type report :: %{
          replica: String.t(),
          frontier_before: [Op.id()],
          frontier_after: [Op.id()],
          accepted: [Op.id()],
          duplicate: [Op.id()],
          quarantined: [{Op.id(), atom()}],
          rejected: [{Op.id(), atom()}],
          semantic_quarantined: [{Op.id(), atom()}] | nil,
          semantic_released: [Op.id()] | nil,
          pending: [Op.id()]
        }

  @typedoc """
  The four keys every delivery result carries, including one decoded from the carrier
  wire (`Lattice.Carrier.Wire.decode_report/1`), which transports only these. A local
  `deliver/3` returns the full `t:report/0`.
  """
  @type outcome :: %{
          required(:accepted) => [Op.id()],
          required(:quarantined) => [{Op.id(), atom()}],
          required(:rejected) => [{Op.id(), atom()}],
          required(:pending) => [Op.id()],
          optional(atom()) => term()
        }

  @doc "Ops in `source` that a peer holding `have` ids lacks, in causal order."
  @spec missing(Log.t(), MapSet.t(Op.id())) :: [Op.t()]
  def missing(%Log{} = source, %MapSet{} = have) do
    source
    |> Log.topo_ops()
    |> Enum.reject(&MapSet.member?(have, &1.id))
  end

  @doc "Shape-filtered missing ops with causal closure for selected non-tombstone ops."
  @spec missing(Log.t(), MapSet.t(Op.id()), Shape.t()) :: [Op.t()]
  def missing(%Log{} = source, %MapSet{} = have, %Shape{} = shape) do
    selected_ops =
      source
      |> Log.topo_ops()
      |> Enum.filter(&Shape.selected?(shape, &1))

    closure_seeds =
      selected_ops
      |> Enum.reject(&(&1.kind == :tombstone))
      |> Enum.map(& &1.id)

    tombstone_ids =
      selected_ops
      |> Enum.filter(&(&1.kind == :tombstone))
      |> MapSet.new(& &1.id)

    closure =
      source
      |> Log.ops()
      |> Dag.reachable(closure_seeds)
      |> MapSet.union(tombstone_ids)

    source
    |> Log.topo_ops()
    |> Enum.filter(&(MapSet.member?(closure, &1.id) and not MapSet.member?(have, &1.id)))
  end

  @doc """
  Apply a batch of ops to a log, buffering missing-dep ops and retrying.

  Options:

    * `:semantic` — a Replica module. When given, the authority judge runs over the log
      before and after the delivery and the report's `semantic_quarantined` and
      `semantic_released` name the verdicts the delivery changed. This reduces the
      whole log twice, so it is off by default and does not belong on a hot sync path.
  """
  @spec deliver(Log.t(), [Op.t()], keyword()) :: {Log.t(), report()}
  def deliver(%Log{} = log, ops, opts \\ []) when is_list(ops) and is_list(opts) do
    report = %{
      replica: log.replica,
      frontier_before: Log.frontier(log),
      frontier_after: [],
      accepted: [],
      duplicate: [],
      quarantined: [],
      rejected: [],
      semantic_quarantined: nil,
      semantic_released: nil,
      pending: []
    }

    {delivered, report} = deliver_loop(log, ops, report)
    report = %{report | frontier_after: frontier_after(report.frontier_before, delivered, report)}

    case Keyword.get(opts, :semantic) do
      nil -> {delivered, report}
      module -> {delivered, Map.merge(report, semantic_delta(module, log, delivered))}
    end
  end

  @doc """
  Reconcile two logs bidirectionally. Returns the two updated logs and a report
  of what was accepted/quarantined on each side. `opts` are passed to `deliver/3`.
  """
  @spec reconcile(Log.t(), Log.t(), keyword()) ::
          {Log.t(), Log.t(), %{into_a: report(), into_b: report()}}
  def reconcile(%Log{} = a, %Log{} = b, opts \\ []) do
    a_missing = missing(b, Log.op_ids(a))
    b_missing = missing(a, Log.op_ids(b))
    {a2, into_a} = deliver(a, a_missing, opts)
    {b2, into_b} = deliver(b, b_missing, opts)
    {a2, b2, %{into_a: into_a, into_b: into_b}}
  end

  # The frontier after delivery without rescanning the log. `referenced` only grows, so
  # nothing outside the prior frontier can rejoin it; the candidates are the prior frontier
  # plus the accepted ops, kept when the delivered log references none of them. Testing
  # against `referenced` (not just the accepted ops' deps) matches `Log.frontier/1` even for
  # a dependency-incomplete log built with `Log.from_ops/2`.
  defp frontier_after(before, _delivered, %{accepted: []}), do: before

  defp frontier_after(before, %Log{referenced: referenced}, %{accepted: accepted}) do
    (before ++ accepted)
    |> Enum.reject(&MapSet.member?(referenced, &1))
    |> Enum.uniq()
    |> Enum.sort()
  end

  defp semantic_delta(module, before, delivered) do
    was = Authority.analyze(module, before)
    now = Authority.analyze(module, delivered)

    quarantined =
      now.reasons
      |> Enum.filter(fn {id, reason} -> Map.get(was.reasons, id) != reason end)
      |> Enum.sort()

    released =
      was.quarantine
      |> MapSet.difference(now.quarantine)
      |> Enum.sort()

    %{semantic_quarantined: quarantined, semantic_released: released}
  end

  defp deliver_loop(log, pending, report) do
    {log, still_pending, report, progressed} =
      Enum.reduce(pending, {log, [], report, false}, fn op, {log, pend, rep, prog} ->
        was_present = Log.has?(log, op.id)

        case Log.accept(log, op) do
          {:ok, log2} ->
            rep = prepend(rep, if(was_present, do: :duplicate, else: :accepted), op.id)
            {log2, pend, rep, true}

          {:quarantined, log2, reason} ->
            {log2, pend, prepend(rep, :quarantined, {op.id, reason}), true}

          {:missing_deps, log2, _missing} ->
            {log2, [op | pend], rep, prog}

          {:rejected, log2, reason} ->
            {log2, pend, prepend(rep, :rejected, {op.id, reason}), true}
        end
      end)

    cond do
      progressed and still_pending != [] -> deliver_loop(log, Enum.reverse(still_pending), report)
      true -> {log, finalize(report, still_pending)}
    end
  end

  defp prepend(report, key, value), do: Map.update!(report, key, &[value | &1])

  defp finalize(report, still_pending) do
    %{
      report
      | accepted: Enum.reverse(report.accepted),
        duplicate: Enum.reverse(report.duplicate),
        quarantined: Enum.reverse(report.quarantined),
        rejected: Enum.reverse(report.rejected),
        pending: Enum.map(still_pending, & &1.id)
    }
  end
end
