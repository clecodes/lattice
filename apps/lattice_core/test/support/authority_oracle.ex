defmodule Lattice.AuthorityOracle do
  @moduledoc """
  A second, independent judge of Thread histories for the property tests.

  It reads op fields and delegation maps only and calls no engine code, so a rule
  the engine gets wrong on every realm alike shows up as a disagreement. The
  conditions come from the documents, cited beside each rule:

    * design: `docs/lattice2_design.md`, the five invariants and "Authority semantics"
    * ADR 0003 (stale holder) and ADR 0004 (succession)
    * plan 149 (delegation leases)
    * the `Lattice.Authority` moduledoc

  Reason atoms are the engine's public names. Signatures are assumed valid (the
  histories are honest), so forged and impostor shapes are not modelled. An
  unknown body raises, so a new generator action cannot pass unmodelled.

  Reasons are sets: no document orders several faults on one op, so every
  applicable fault is collected and the engine's reason must be one of them.

  Where the documents are silent these choices are assumed:

    * A1: a claim that did not see the current acquisition is `:double_transfer`.
    * A2: a heartbeat by a non-holder gets no verdict and no effect.
    * A3: a successor self-issue confers only once an honored claim carrying it
      is in the past.
    * A4: identical delegation content is one delegation.
    * A5: revocation applies to holder changes as it does to commands.
    * A6: a transfer loses only if another key holds when canonical order reaches it.
    * A7: last activity is one value per role, the maximum tick seen.
  """

  @role :moderator
  @commands [:set_title, :post, :join, :leave, :lock, :unlock]
  @role_commands [:lock, :unlock]

  @doc "Verdicts for `ops`, a map of op id to op: faulted ids with reasons, and the holder."
  def judge(ops) do
    order = canonical_order(ops)
    base = context(ops, order)

    state = %{faults: %{}, beacons: [], revokes: [], changes: []}

    # Beacons and revokes reach every op that did not see them, including ones
    # earlier in canonical order, so both are settled before anything they bite.
    state = Enum.reduce(order, state, &judge_beacon(base, ops[&1], &2))
    state = Enum.reduce(order, state, &judge_revoke(base, ops[&1], &2))
    state = Enum.reduce(order, state, &judge_holder_change(base, ops[&1], &2))
    state = Enum.reduce(order, state, &judge_grant(base, ops[&1], &2))
    state = Enum.reduce(order, state, &judge_command(base, ops[&1], &2))

    %{faults: state.faults, holder: holder(state.changes)}
  end

  @doc "`:ok` when an engine analysis matches `verdicts`, else what differs."
  def compare(analysis, verdicts) do
    faulted = MapSet.new(Map.keys(verdicts.faults))

    differences =
      [
        reasons_for: {MapSet.new(Map.keys(analysis.reasons)), faulted},
        quarantine: {analysis.quarantine, faulted},
        holder: {analysis.holders[@role], verdicts.holder}
      ]
      |> Enum.reject(fn {_what, {engine, oracle}} -> engine == oracle end)

    unexplained =
      for {id, reason} <- analysis.reasons,
          allowed = Map.get(verdicts.faults, id, MapSet.new()),
          not MapSet.member?(allowed, reason),
          do: {id, reason, MapSet.to_list(allowed)}

    case {differences, unexplained} do
      {[], []} -> :ok
      _ -> {:mismatch, differences, unexplained}
    end
  end

  # --- history ---------------------------------------------------------------

  # design invariant 3, ADR 0002: topological order, smallest op id first.
  defp canonical_order(ops), do: canonical_order(ops, Map.keys(ops), MapSet.new(), [])

  defp canonical_order(_ops, [], _done, order), do: Enum.reverse(order)

  defp canonical_order(ops, waiting, done, order) do
    next =
      waiting
      |> Enum.filter(fn id -> Enum.all?(ops[id].deps, &MapSet.member?(done, &1)) end)
      |> Enum.min()

    canonical_order(ops, List.delete(waiting, next), MapSet.put(done, next), [next | order])
  end

  defp context(ops, order) do
    past =
      Enum.reduce(order, %{}, fn id, past ->
        Map.put(past, id, causal_past(ops[id].deps, past))
      end)

    [{root, policies}] =
      for %{body: {:genesis, _delegation, policies}} = op <- Map.values(ops),
          do: {op.author, policies}

    intros =
      Enum.reduce(order, %{}, fn id, intros ->
        case delegation_of(ops[id]) do
          nil -> intros
          d -> Map.update(intros, d.id, {d, [id]}, fn {d, ids} -> {d, [id | ids]} end)
        end
      end)

    %{
      root: root,
      policy: Map.fetch!(policies, @role),
      past: past,
      intros: intros,
      heartbeats: for(%{body: {:heartbeat, @role, tick}} = op <- Map.values(ops), do: {op, tick})
    }
  end

  defp causal_past(deps, past) do
    Enum.reduce(deps, MapSet.new(deps), &MapSet.union(&2, Map.fetch!(past, &1)))
  end

  # Every body the generators emit; anything else has no model here.
  defp delegation_of(%{kind: :command, body: {name, _args}}) when name in @commands, do: nil
  defp delegation_of(%{kind: :authority, body: {:genesis, d, _policies}}), do: d
  defp delegation_of(%{kind: :authority, body: {:grant, d}}), do: d
  defp delegation_of(%{kind: :authority, body: {:transfer, @role, d, _tick}}), do: d
  defp delegation_of(%{kind: :authority, body: {:succeed, @role, d, _tick}}), do: d
  defp delegation_of(%{kind: :authority, body: {:heartbeat, @role, _tick}}), do: nil
  defp delegation_of(%{kind: :authority, body: {:beacon, _epoch}}), do: nil
  defp delegation_of(%{kind: :authority, body: {:revoke, _id}}), do: nil

  defp saw?(base, op, id), do: MapSet.member?(base.past[op.id], id)

  defp fault(state, _op, []), do: state

  defp fault(state, op, reasons) do
    update_in(state.faults, fn faults ->
      Map.update(faults, op.id, MapSet.new(reasons), &Enum.into(reasons, &1))
    end)
  end

  defp faulted?(reasons, condition, reason),
    do: if(condition, do: [reason | reasons], else: reasons)

  # --- delegations -----------------------------------------------------------

  # design "Cap-gated append", moduledoc "attenuation": a child names a sound
  # parent, is issued by its audience and grants no more, for no longer (plan 149).
  defp delegation_faults(_base, %{parent_id: nil}), do: []

  defp delegation_faults(base, d) do
    case base.intros[d.parent_id] do
      nil ->
        [:missing_parent]

      {parent, _ids} ->
        []
        |> faulted?(delegation_faults(base, parent) != [], :invalid_parent)
        |> faulted?(not attenuates?(d, parent), :not_attenuated)
    end
  end

  defp attenuates?(child, parent) do
    child.issuer == parent.audience and MapSet.subset?(child.ops, parent.ops) and
      MapSet.subset?(child.roles, parent.roles) and (not child.live or parent.live) and
      lease_within?(child.expires_epoch, parent.expires_epoch)
  end

  defp lease_within?(_child, nil), do: true
  defp lease_within?(nil, _parent), do: false
  defp lease_within?(child, parent), do: child <= parent

  # A delegation and its parents, child first. A missing parent ends the chain.
  defp chain(base, id) do
    case base.intros[id] do
      nil -> []
      {d, _ids} -> [d | if(d.parent_id, do: chain(base, d.parent_id), else: [])]
    end
  end

  # Whether the whole chain confers anything at `op`.
  defp usable?(base, state, op, d) do
    delegation_faults(base, d) == [] and
      Enum.all?(chain(base, d.id), &rooted?(base, state, op, &1))
  end

  defp rooted?(_base, _state, _op, %{parent_id: parent}) when parent != nil, do: true

  defp rooted?(base, state, op, d) do
    genesis?(base, d) or
      Enum.any?(state.changes, &(&1.claimed == d.id and saw?(base, op, &1.op)))
  end

  defp genesis?(base, d), do: d.issuer == base.root and d.audience == base.root

  # design "Revocation", A5: the chain holds a revoked id and `op` is not before the revoke.
  defp revoked?(base, state, op, d) do
    ids = MapSet.new(chain(base, d.id), & &1.id)

    Enum.any?(state.revokes, fn {revoke, id} ->
      MapSet.member?(ids, id) and not saw?(base, revoke, op.id)
    end)
  end

  # plan 149: some link expired and `op` is not before the beacon that passed it.
  defp lapsed?(base, state, op, d) do
    Enum.any?(chain(base, d.id), fn link ->
      link.expires_epoch != nil and
        Enum.any?(state.beacons, fn {beacon, epoch} ->
          epoch > link.expires_epoch and not saw?(base, beacon, op.id)
        end)
    end)
  end

  # --- beacons, revokes, grants ----------------------------------------------

  # plan 149: root-authored and above every honored beacon in its past.
  defp judge_beacon(base, %{body: {:beacon, epoch}} = op, state) do
    stale? =
      Enum.any?(state.beacons, fn {beacon, seen} ->
        saw?(base, op, beacon.id) and seen >= epoch
      end)

    reasons =
      []
      |> faulted?(op.author != base.root, :unauthorized_beacon)
      |> faulted?(stale?, :stale_beacon)

    case reasons do
      [] -> update_in(state.beacons, &[{op, epoch} | &1])
      _ -> fault(state, op, reasons)
    end
  end

  defp judge_beacon(_base, _op, state), do: state

  # moduledoc "Revocation authority": only the issuer or the root.
  defp judge_revoke(base, %{body: {:revoke, id}} = op, state) do
    case base.intros[id] do
      {d, _ids} when op.author == d.issuer or op.author == base.root ->
        update_in(state.revokes, &[{op, id} | &1])

      _ ->
        fault(state, op, [:unauthorized_revoke])
    end
  end

  defp judge_revoke(_base, _op, state), do: state

  defp judge_grant(base, %{body: {:grant, d}} = op, state),
    do: fault(state, op, delegation_faults(base, d))

  defp judge_grant(_base, _op, state), do: state

  # --- holder changes, folded in canonical order -----------------------------

  defp judge_holder_change(_base, %{body: {:genesis, d, _policies}} = op, state),
    do: acquire(state, op, d.audience, 0, nil)

  # design "Serialized authority" and "Double transfer".
  defp judge_holder_change(base, %{body: {:transfer, @role, d, tick}} = op, state) do
    broken = delegation_faults(base, d)

    usable? =
      usable?(base, state, op, d) and d.issuer == op.author and MapSet.member?(d.roles, @role)

    reasons =
      broken
      |> faulted?(not usable?, :invalid_transfer)
      |> faulted?(holder_at(base, state, op) != op.author, :transfer_not_holder)
      |> faulted?(revoked?(base, state, op, d), :revoked_capability)
      |> faulted?(holder(state.changes) != op.author, :double_transfer)

    case reasons do
      [] -> acquire(state, op, d.audience, tick, nil)
      _ -> fault(state, op, reasons)
    end
  end

  # ADR 0004 legacy tick mode, A1.
  defp judge_holder_change(base, %{body: {:succeed, @role, d, tick}} = op, state) do
    successor = base.policy.successor

    self_issued? =
      d.issuer == op.author and d.audience == op.author and d.parent_id == nil and
        MapSet.member?(d.roles, @role)

    premature? = tick < last_active(base, state, op) + base.policy.dormant_ticks
    [current | _] = state.changes

    reasons =
      []
      |> faulted?(op.author != successor, :unauthorized_succession)
      |> faulted?(not self_issued?, :invalid_succession)
      |> faulted?(revoked?(base, state, op, d), :revoked_capability)
      |> faulted?(premature?, :premature_succession)
      |> faulted?(not saw?(base, op, current.op), :double_transfer)

    case reasons do
      [] -> acquire(state, op, op.author, tick, d.id)
      _ -> fault(state, op, reasons)
    end
  end

  defp judge_holder_change(_base, _op, state), do: state

  # Newest first. `claimed` is the self-issue an honored claim confers (A3).
  defp acquire(state, op, holder, tick, claimed) do
    change = %{op: op.id, holder: holder, tick: tick, claimed: claimed}
    update_in(state.changes, &[change | &1])
  end

  defp holder([]), do: nil
  defp holder([current | _]), do: current.holder

  # ADR 0003 clause 1: the holder from the changes in `op`'s causal past.
  defp holder_at(base, state, op),
    do: holder(Enum.filter(state.changes, &saw?(base, op, &1.op)))

  # ADR 0004, A7: acquisitions set it, the holder's own heartbeats advance it.
  defp last_active(base, state, claim) do
    acquired = for c <- state.changes, saw?(base, claim, c.op), do: c.tick

    beats =
      for {op, tick} <- base.heartbeats,
          saw?(base, claim, op.id),
          holder_at(base, state, op) == op.author,
          do: tick

    Enum.max(acquired ++ beats)
  end

  # --- commands --------------------------------------------------------------

  defp judge_command(base, %{kind: :command, body: {name, _args}} = op, state) do
    case base.intros[op.cap] do
      nil -> fault(state, op, [:no_capability])
      {d, intro_ids} -> fault(state, op, command_faults(base, state, op, name, d, intro_ids))
    end
  end

  defp judge_command(_base, _op, state), do: state

  # design "Cap-gated append" and ADR 0003. A command introduces no delegation, so
  # a broken chain makes its cap unusable and the grant-level reasons stay on the
  # introducing op.
  defp command_faults(base, state, op, name, d, intro_ids) do
    needs_role? = name in @role_commands

    []
    |> faulted?(not usable?(base, state, op, d), :invalid_capability)
    |> faulted?(d.audience != op.author, :capability_wrong_audience)
    |> faulted?(not MapSet.member?(d.ops, name), :operation_not_granted)
    |> faulted?(needs_role? and not MapSet.member?(d.roles, @role), :role_not_granted)
    |> faulted?(not Enum.any?(intro_ids, &saw?(base, op, &1)), :capability_not_visible)
    |> faulted?(revoked?(base, state, op, d), :revoked_capability)
    |> faulted?(lapsed?(base, state, op, d), :lease_expired)
    |> Kernel.++(if needs_role?, do: holder_faults(base, state, op), else: [])
  end

  # ADR 0003: hold the role at the op's position, and the next holder change
  # after that acquisition must have seen the op.
  defp holder_faults(base, state, op) do
    oldest_first = Enum.reverse(state.changes)
    acquired = oldest_first |> Enum.filter(&saw?(base, op, &1.op)) |> List.last()

    if acquired.holder == op.author do
      case oldest_first |> Enum.drop_while(&(&1 != acquired)) |> Enum.drop(1) do
        [next | _] ->
          if MapSet.member?(base.past[next.op], op.id), do: [], else: [:stale_holder]

        [] ->
          []
      end
    else
      [:not_holder]
    end
  end
end
