defmodule Lattice.FormalAuthorityCorpus do
  @moduledoc """
  Builds `formal/vectors/authority_v1.json`: signed operation sets for a legacy-family
  replica, with what `Lattice.Authority` and `Lattice.state/2` make of each.

  The Lean model in `formal/lean` judges and reduces the same cases. The file holds an
  abstraction of each operation, not its bytes: whether a delegation's signature
  verifies, whether it names this replica and whether its audience matches the root
  commitment are recorded as booleans BEAM computed. Ids are renamed. Operation ids
  become fixed-width ranks, which keeps their byte order, the only thing besides
  equality the judge uses them for. Keys become actor names.

  Because the file is an abstraction, BEAM cannot recompute it from the file. The test
  rebuilds every case from its seed and requires the result to equal the committed file.

  Out of scope, and never generated: bounded continuation, witnessed beacons, witnessed
  recovery, certificates, and replicas overriding the application callbacks.
  """

  alias Lattice.Authority
  alias Lattice.Authority.Delegation
  alias Lattice.Crdt.CausalList
  alias Lattice.{Identity, Log, Op, Reduce}

  defmodule Replica do
    @moduledoc false
    use Lattice.Replica

    # Names are borrowed from the closed carrier vocabulary, which a test requires of
    # every replica module, test-only ones included.
    state do
      field(:title, merge: :lww)
      field(:summary, authority: :moderator)
      field(:description, authority: :clerk)
      field(:messages, merge: :causal_list)
    end

    command(:post, [:effects], do: effects)
    command(:set_title, [:value], do: [{:title, {:write, value}}])
  end

  @actors ~w(r a b c)
  @roles [:clerk, :moderator]
  @commands [:post, :set_title]
  @generated 220

  def path, do: Path.expand("../../../../formal/vectors/authority_v1.json", __DIR__)

  def fields do
    for {name, spec} <- Replica.__lattice_fields__() do
      kind =
        case spec do
          %{kind: :authority} -> "lww"
          %{crdt: :lww} -> "lww"
          %{crdt: :causal_list} -> "causal_list"
        end

      [Atom.to_string(name), kind]
    end
  end

  def roles, do: Enum.map(@roles, &Atom.to_string/1)

  # --- Worlds -------------------------------------------------------------

  # A world is a set of signed operations plus what each actor has seen. An actor
  # authors on top of the frontier of its own view, so partitions and merges arise
  # from who has synced with whom.
  defp world(name, bound?) do
    ids = Map.new(@actors, &{&1, Identity.from_seed(&1, "formal-authority:#{&1}")})
    base = "formal:authority:" <> name

    %{
      replica: if(bound?, do: Authority.bind_replica(base, ids["r"].pub), else: base),
      bound?: bound?,
      ids: ids,
      ops: [],
      views: Map.new(@actors, &{&1, MapSet.new()}),
      pool: [],
      successors: %{}
    }
  end

  defp pub(w, actor), do: w.ids[actor].pub

  defp frontier(w, view) do
    referenced =
      for op <- w.ops, MapSet.member?(view, op.id), dep <- op.deps, into: MapSet.new(), do: dep

    view |> Enum.reject(&MapSet.member?(referenced, &1)) |> Enum.sort()
  end

  defp author(w, actor, kind, body, opts \\ []) do
    deps = Keyword.get_lazy(opts, :deps, fn -> frontier(w, w.views[actor]) end)
    op = sign(w, actor, deps, kind, body, Keyword.get(opts, :cap))

    if Enum.any?(w.ops, &(&1.id == op.id)) do
      {w, op}
    else
      w = %{w | ops: [op | w.ops], views: Map.update!(w.views, actor, &MapSet.put(&1, op.id))}
      {%{w | pool: pool_add(w.pool, body)}, op}
    end
  end

  # A body the canonical encoding refuses (a negative or oversized tick) cannot be
  # signed. The judge does not verify operation signatures, so such an operation gets a
  # stand-in id; it could only reach a log through a codec that does not re-encode.
  defp sign(w, actor, deps, kind, body, cap) do
    Op.new(w.ids[actor], w.replica, deps, kind, body, cap: cap)
  rescue
    _ ->
      id =
        :crypto.hash(:sha256, :erlang.term_to_binary(stable({actor, deps, kind, body, cap})))
        |> Base.url_encode64(padding: false)

      %Op{
        id: id,
        replica: w.replica,
        author: pub(w, actor),
        deps: Enum.sort(deps),
        kind: kind,
        body: body,
        cap: cap,
        sig: <<>>
      }
  end

  defp pool_add(pool, body) do
    case delegation_of(body) do
      %Delegation{} = d -> if d in pool, do: pool, else: pool ++ [d]
      nil -> pool
    end
  end

  defp delegation_of({:genesis, %Delegation{} = d, _}), do: d
  defp delegation_of({:grant, %Delegation{} = d}), do: d
  defp delegation_of({:transfer, _, %Delegation{} = d, _}), do: d
  defp delegation_of({:succeed, _, %Delegation{} = d, _}), do: d
  defp delegation_of(_), do: nil

  defp sync(w, a, b) do
    both = MapSet.union(w.views[a], w.views[b])
    %{w | views: w.views |> Map.put(a, both) |> Map.put(b, both)}
  end

  defp sync_all(w) do
    all = MapSet.new(w.ops, & &1.id)
    %{w | views: Map.new(w.views, fn {actor, _} -> {actor, all} end)}
  end

  defp genesis(w, opts \\ []) do
    actor = Keyword.get(opts, :actor, "r")

    d =
      Delegation.genesis(w.ids[actor], w.replica,
        ops: Keyword.get(opts, :ops, @commands),
        roles: Keyword.get(opts, :roles, @roles)
      )

    policies =
      Map.new(Keyword.get(opts, :policies, []), fn {role, successor, dormant} ->
        policy = if successor, do: %{successor: pub(w, successor)}, else: %{}
        policy = if dormant == :absent, do: policy, else: Map.put(policy, :dormant_ticks, dormant)
        {role, policy}
      end)

    author(w, Keyword.get(opts, :author, actor), :authority, {:genesis, d, policies}, opts)
  end

  defp deleg(w, issuer, audience, opts) do
    Delegation.new(w.ids[issuer], Keyword.get(opts, :replica, w.replica), pub(w, audience),
      ops: Keyword.get(opts, :ops, []),
      roles: Keyword.get(opts, :roles, []),
      parent_id: Keyword.get(opts, :parent),
      expires_epoch: Keyword.get(opts, :expires)
    )
  end

  # --- Hand-written scenarios ---------------------------------------------

  # Each takes a salt that changes ids without changing meaning, and names two
  # operations whose relative id order decides the outcome. `build/0` keeps one
  # variant for each order.
  defp scenarios do
    [
      {"concurrent transfers by the holder: the first in canonical order wins",
       fn salt ->
         {w, g} = genesis(world("double", true))
         w = sync_all(w)
         {w, ta} = transfer(w, "r", "a", :moderator, g, salt)
         deps = [g.id]
         {w, tb} = transfer(w, "r", "b", :moderator, g, salt + 100, deps: deps)
         w = sync_all(w)
         {w, _} = command(w, "a", summary("from-a"), ta)
         {w, _} = command(w, "b", summary("from-b"), tb)
         {w, ta.id, tb.id}
       end},
      {"unbound replica with two geneses: the first in canonical order is the root",
       fn salt ->
         w = world("unbound", false)
         {w, g1} = genesis(w, policies: [{:moderator, "a", salt}])
         {w, g2} = genesis(w, actor: "c", deps: [], policies: [{:clerk, "b", salt}])
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:beacon, 1})
         {w, _} = author(w, "c", :authority, {:beacon, 2})
         {w, _} = author(w, "r", :tombstone, :closed)
         {w, _} = author(w, "c", :tombstone, :closed)
         {w, g1.id, g2.id}
       end},
      {"concurrent geneses by the root: the later in canonical order sets the policy",
       fn salt ->
         {w, g} = genesis(world("policy", true), policies: [{:moderator, "a", 50 + salt}])
         {w, g2} = genesis(w, deps: [g.id], policies: [{:moderator, "a", 1}])
         {w, g3} = genesis(w, deps: [g.id], policies: [{:moderator, "a", 9}])
         w = sync_all(w)
         {w, _} = succeed(w, "a", :moderator, 3)
         {w, g2.id, g3.id}
       end},
      {"concurrent succession and transfer: only the first to reach the timeline holds",
       fn salt ->
         {w, g} = genesis(world("race", true), policies: [{:moderator, "a", 2}])
         w = sync_all(w)
         {w, s} = succeed(w, "a", :moderator, 4 + salt)
         {w, t} = transfer(w, "r", "b", :moderator, g, 1, deps: [g.id])
         w = sync_all(w)
         {w, _} = command(w, "a", summary("successor"), s)
         {w, _} = command(w, "b", summary("transferee"), t)
         {w, _} = command(w, "r", summary("old-holder"), g)
         {w, s.id, t.id}
       end},
      {"two concurrent claims by the successor: the second is a double transfer",
       fn salt ->
         {w, g} = genesis(world("claims", true), policies: [{:clerk, "b", 1}])
         {w, s1} = succeed(w, "b", :clerk, 5 + salt, deps: [g.id])
         {w, s2} = succeed(w, "b", :clerk, 60 + salt, deps: [g.id], ops: [:post])
         {sync_all(w), s1.id, s2.id}
       end},
      {"bound replica with an impostor genesis: the committed key is the root in either order",
       fn salt ->
         w = world("impostor", true)
         {w, g1} = genesis(w, policies: [{:moderator, "a", salt}])
         {w, g2} = genesis(w, actor: "c", deps: [], policies: [{:clerk, "b", salt}])
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:beacon, 1})
         {w, _} = author(w, "c", :authority, {:beacon, 2})
         {w, _} = author(w, "r", :tombstone, :closed)
         {w, _} = author(w, "c", :tombstone, :closed)
         {w, g1.id, g2.id}
       end},
      {"concurrent root beacons: the lower epoch counts even when it sorts later",
       fn salt ->
         {w, g} = genesis(world("beacons-#{salt}", true))
         {w, high} = author(w, "r", :authority, {:beacon, 5}, deps: [g.id])
         {w, low} = author(w, "r", :authority, {:beacon, 3}, deps: [g.id])
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:beacon, 4})
         {w, _} = author(w, "r", :authority, {:beacon, 6})
         {w, high.id, low.id}
       end},
      # r transfers the role away and gets it back. A third transfer by r, written
      # having seen neither, is judged against whoever holds the role when it sorts.
      {"a holder that lost and regained the role, and its transfer written before either",
       fn salt ->
         {w, g} = genesis(world("regained-#{salt}", true), policies: [{:moderator, "c", 2}])
         w = sync_all(w)
         {w, away} = transfer(w, "r", "a", :moderator, g, 5)
         w = sync_all(w)
         {w, back} = transfer(w, "a", "r", :moderator, away, 50)
         {w, blind} = transfer(w, "r", "b", :moderator, g, 1, deps: [g.id])
         {w, claim} = succeed(w, "c", :moderator, 10, deps: [blind.id])
         {w, _} = command(w, "c", summary("successor"), claim, deps: [claim.id])
         w = sync_all(w)
         {w, _} = command(w, "b", summary("transferee"), blind)
         {w, _} = command(w, "r", summary("regained"), back)
         {w, max(away.id, back.id), blind.id}
       end}
    ]
  end

  defp fixed_cases do
    [
      {"stale holder: a write concurrent with the transfer that moved the role away",
       fn ->
         {w, g} = genesis(world("stale", true))
         w = sync_all(w)
         {w, _} = command(w, "r", summary("before"), g)
         {w, t} = transfer(w, "r", "a", :moderator, g, 1)
         {w, _} = command(w, "r", summary("concurrent"), g, deps: [g.id])
         w = sync_all(w)
         {w, _} = command(w, "r", summary("after"), g)
         {w, _} = command(w, "a", summary("new-holder"), t)
         w
       end},
      {"revocation: a command not causally before the revoke is refused",
       fn ->
         {w, g} = genesis(world("revoke", true))
         {w, gr} = grant(w, "r", "a", g, ops: [:post, :set_title])
         w = sync_all(w)
         {w, _} = command(w, "a", {:set_title, ["seen"]}, gr)
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:revoke, delegation_of(gr.body).id})
         {w, _} = command(w, "a", {:set_title, ["concurrent"]}, gr)
         w = sync_all(w)
         {w, _} = command(w, "a", {:set_title, ["after"]}, gr)
         {w, _} = author(w, "b", :authority, {:revoke, delegation_of(g.body).id})
         {w, _} = author(w, "a", :authority, {:revoke, "no-such-delegation"})
         w
       end},
      {"lease: a beacon past the expiry lapses commands not causally before it",
       fn ->
         {w, g} = genesis(world("lease", true))
         {w, gr} = grant(w, "r", "a", g, ops: [:set_title], expires: 2)
         {w, child} = grant(w, "r", "b", g, ops: [:set_title], expires: 9)
         w = sync_all(w)
         # Under the lease but outliving it, so not a valid attenuation.
         {w, outlives} = grant(w, "a", "c", gr, ops: [:set_title])
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:beacon, 2})
         w = sync_all(w)
         {w, _} = command(w, "a", {:set_title, ["within"]}, gr)
         w = sync_all(w)
         {w, _} = author(w, "r", :authority, {:beacon, 3})
         {w, _} = command(w, "a", {:set_title, ["lapsed"]}, gr)
         {w, _} = command(w, "b", {:set_title, ["longer"]}, child)
         w = sync_all(w)
         {w, _} = command(w, "c", {:set_title, ["outlives"]}, outlives)
         {w, _} = author(w, "r", :authority, {:beacon, 3})
         {w, _} = author(w, "a", :authority, {:beacon, 7})
         sync_all(w)
       end},
      {"succession: premature, then honored, and a heartbeat that pushes it out",
       fn ->
         {w, g} = genesis(world("succession", true), policies: [{:moderator, "a", 5}])
         w = sync_all(w)
         {w, _} = succeed(w, "a", :moderator, 4)
         {w, _} = succeed(w, "b", :moderator, 9)
         {w, _} = author(w, "r", :authority, {:heartbeat, :moderator, 3})
         {w, _} = author(w, "c", :authority, {:heartbeat, :moderator, 99})
         w = sync_all(w)
         other = deleg(w, "b", "b", roles: [:moderator], ops: [:post])
         {w, _} = author(w, "a", :authority, {:succeed, :moderator, other, 8})
         {w, _} = succeed(w, "a", :moderator, 7)
         {w, s} = succeed(w, "a", :moderator, 8)
         {w, _} = command(w, "a", summary("successor"), s)
         {w, _} = command(w, "r", summary("deposed"), g)
         w
       end},
      {"a successor's self-issue is a capability only after its claim is honored",
       fn ->
         {w, g} = genesis(world("candidate", true), policies: [{:clerk, "a", 3}])
         w = sync_all(w)
         {w, early} = succeed(w, "a", :clerk, 1)
         {w, _} = command(w, "a", description("too-early"), early)
         {w, late} = succeed(w, "a", :clerk, 6, ops: [:post])
         {w, _} = command(w, "a", description("honored"), late)
         {w, sub} = grant(w, "a", "b", late, ops: [:post])
         w = sync_all(w)
         {w, _} = command(w, "b", {:post, [[{:messages, {:append, "via-successor"}}]]}, sub)
         {w, _} = command(w, "c", description("stranger"), g)
         w
       end},
      {"a forged copy of a delegation does not poison the genuine one",
       fn ->
         {w, g} = genesis(world("forged", true))
         {w, gr} = grant(w, "r", "a", g, ops: [:set_title])
         d = delegation_of(gr.body)
         {w, _} = author(w, "c", :authority, {:grant, %{d | sig: :binary.copy(<<0>>, 64)}})
         w = sync_all(w)
         {w, _} = author(w, "c", :authority, {:grant, %{d | audience: pub(w, "c")}})
         w = sync_all(w)
         {w, _} = command(w, "a", {:set_title, ["genuine"]}, gr)
         {w, _} = command(w, "c", {:set_title, ["forged"]}, gr)
         w
       end},
      {"delegation chain faults",
       fn ->
         {w, g} = genesis(world("chain", true))
         gd = delegation_of(g.body)
         w = sync_all(w)
         {w, wide} = raw_grant(w, "r", deleg(w, "r", "a", ops: [:post, :nope], parent: gd.id))
         {w, orphan} = raw_grant(w, "a", deleg(w, "a", "b", ops: [:post], parent: "missing"))
         {w, unrooted} = raw_grant(w, "b", deleg(w, "b", "b", ops: [:post]))
         {w, foreign} = raw_grant(w, "r", deleg(w, "r", "a", ops: [:post], replica: "elsewhere"))
         {w, stranger} = raw_grant(w, "c", deleg(w, "c", "a", ops: [:post], parent: gd.id))
         {w, ok} = raw_grant(w, "r", deleg(w, "r", "a", ops: [:post], parent: gd.id))
         okd = delegation_of(ok.body)
         {w, below} = raw_grant(w, "a", deleg(w, "a", "b", ops: [:post], parent: okd.id))
         wd = delegation_of(wide.body)
         {w, under_bad} = raw_grant(w, "a", deleg(w, "a", "b", ops: [:post], parent: wd.id))
         w = sync_all(w)
         post = {:post, [[{:messages, {:append, "m"}}]]}

         Enum.reduce(
           [{"a", wide}, {"b", orphan}, {"b", unrooted}, {"a", foreign}, {"a", stranger}] ++
             [{"a", ok}, {"b", below}, {"b", under_bad}, {"c", ok}],
           w,
           fn {actor, cap}, w -> elem(command(w, actor, post, cap), 0) end
         )
       end},
      {"a transfer must be authored by the issuer of the delegation it carries",
       fn ->
         {w, g} = genesis(world("issuer", true))
         {w, gr} = grant(w, "r", "a", g, ops: [:post], roles: [:moderator])
         w = sync_all(w)
         parent = delegation_of(gr.body).id
         d = deleg(w, "a", "b", ops: [:post], roles: [:moderator], parent: parent)
         {w, t} = author(w, "r", :authority, {:transfer, :moderator, d, 1})
         w = sync_all(w)
         {w, _} = command(w, "b", summary("transferee"), t)
         {w, _} = command(w, "r", summary("holder"), g)
         w
       end},
      {"malformed commands and ticks",
       fn ->
         {w, g} = genesis(world("malformed", true))
         w = sync_all(w)
         cap = delegation_of(g.body).id
         {w, _} = author(w, "r", :command, {:nope, [1]}, cap: cap)
         {w, _} = author(w, "r", :command, {:set_title, [1, 2]}, cap: cap)
         {w, _} = author(w, "r", :command, {:post, [[{:title, :bad}]]}, cap: cap)
         {w, _} = author(w, "r", :command, :weird, cap: cap)
         {w, _} = author(w, "r", :command, {:set_title, ["no-cap"]})
         {w, _} = author(w, "r", :command, {:set_title, ["unknown-cap"]}, cap: "no-such-cap")
         {w, _} = author(w, "r", :authority, {:heartbeat, :moderator, -1})
         {w, _} = author(w, "r", :authority, {:heartbeat, :mayor, -1})
         d = deleg(w, "r", "a", roles: [:moderator], parent: cap)
         {w, t} = author(w, "r", :authority, {:transfer, :moderator, d, -1})
         {w, _} = command(w, "a", summary("never-introduced"), t)
         s = deleg(w, "a", "a", roles: [:moderator])
         {w, _} = author(w, "a", :authority, {:succeed, :moderator, s, -1})
         {w, _} = author(w, "a", :authority, {:succeed, :moderator, s, :bogus})
         {w, _} = author(w, "r", :authority, {:beacon, -1})
         {w, _} = author(w, "r", :inbox, {:request, "ref", {:set_title, ["x"]}})
         {w, _} = author(w, "r", :authority, {:unknown_body, 1})
         w
       end},
      {"genesis faults on a bound replica",
       fn ->
         {w, g} = genesis(world("genesis", true), policies: [{:moderator, "a", 1}])
         gd = delegation_of(g.body)
         {w, _} = genesis(w, actor: "c", policies: [{:moderator, "c", 0}])
         w = sync_all(w)
         usurp = %{moderator: %{successor: pub(w, "b"), dormant_ticks: 0}}
         {w, _} = author(w, "b", :authority, {:genesis, gd, usurp})
         {w, _} = succeed(w, "b", :moderator, 5)
         child = deleg(w, "r", "r", roles: [:clerk], ops: [:post], parent: gd.id)
         {w, _} = author(w, "r", :authority, {:genesis, child, %{}})
         self_issue = deleg(w, "a", "a", roles: [:moderator], ops: [:post])
         {w, _} = author(w, "a", :authority, {:genesis, self_issue, %{}})
         {w, _} = author(w, "a", :authority, {:succeed, :moderator, self_issue, 5})
         sync_all(w)
       end}
    ]
  end

  defp summary(value), do: {:post, [[{:summary, {:write, value}}]]}
  defp description(value), do: {:post, [[{:description, {:write, value}}]]}

  defp command(w, actor, body, cap_op, opts \\ []) do
    author(w, actor, :command, body, [{:cap, delegation_of(cap_op.body).id} | opts])
  end

  defp grant(w, issuer, audience, parent_op, opts) do
    d = deleg(w, issuer, audience, [{:parent, delegation_of(parent_op.body).id} | opts])
    author(w, issuer, :authority, {:grant, d})
  end

  defp raw_grant(w, actor, d), do: author(w, actor, :authority, {:grant, d})

  defp transfer(w, from, to, role, parent_op, tick, opts \\ []) do
    d =
      deleg(w, from, to,
        ops: [:post],
        roles: [role],
        parent: delegation_of(parent_op.body).id
      )

    author(w, from, :authority, {:transfer, role, d, tick}, opts)
  end

  defp succeed(w, actor, role, proof, opts \\ []) do
    d = deleg(w, actor, actor, ops: Keyword.get(opts, :ops, @commands), roles: [role])
    author(w, actor, :authority, {:succeed, role, d, proof}, opts)
  end

  # `term_to_binary` writes a small map's keys in atom-table order, which depends on
  # what the VM loaded first. Stand-in ids must not, so maps become sorted lists.
  defp stable(%_{} = struct), do: struct |> Map.from_struct() |> stable()
  defp stable(map) when is_map(map), do: map |> Enum.map(&stable/1) |> Enum.sort()
  defp stable(list) when is_list(list), do: Enum.map(list, &stable/1)

  defp stable(tuple) when is_tuple(tuple),
    do: tuple |> Tuple.to_list() |> stable() |> List.to_tuple()

  defp stable(other), do: other

  # --- Generated walks ----------------------------------------------------

  defp generated_case(index) do
    :rand.seed(:exsss, {index, 20_261_202, 11})
    w = world("walk-#{index}", chance(85))

    policies =
      for role <- @roles, chance(70) do
        {role, Enum.random([nil | tl(@actors)]), Enum.random([:absent, "soon", 0, 1, 2, 4, 6])}
      end

    {w, g} = genesis(w, policies: policies)
    w = %{w | successors: Map.new(policies, fn {role, successor, _} -> {role, successor} end)}
    w = if chance(90), do: sync_all(w), else: w

    # Most walks start with a few ordinary grants so that later steps have real
    # capabilities to use, misuse and revoke.
    w =
      Enum.reduce(tl(@actors), w, fn actor, w ->
        if chance(60) do
          ops = Enum.random([@commands, [:set_title], [:post]])
          expires = if chance(35), do: :rand.uniform(5)
          elem(grant(w, "r", actor, g, ops: ops, expires: expires), 0)
        else
          w
        end
      end)

    w = if chance(80), do: sync_all(w), else: w
    w = Enum.reduce(1..(8 + :rand.uniform(22)), w, fn _, w -> step(w) end)
    w = if chance(50), do: sync_all(w), else: w

    frontier =
      if chance(25), do: w.ops |> Enum.take_random(:rand.uniform(2)) |> Enum.map(& &1.id)

    {"walk #{index}", w, frontier}
  end

  defp chance(percent), do: :rand.uniform(100) <= percent

  defp step(w) do
    holding = Enum.filter(@actors, &(held(w, &1) != []))
    actor = if chance(65), do: pick(holding, "r"), else: Enum.random(@actors)

    case :rand.uniform(100) do
      n when n <= 14 -> sync(w, actor, Enum.random(@actors))
      n when n <= 46 -> random_command(w, actor)
      n when n <= 56 -> random_grant(w, actor)
      n when n <= 68 -> random_transfer(w, actor)
      n when n <= 75 -> random_succeed(w, actor)
      n when n <= 79 -> random_heartbeat(w, actor)
      n when n <= 85 -> random_revoke(w, actor)
      n when n <= 92 -> random_beacon(w, actor)
      n when n <= 94 -> elem(author(w, actor, :tombstone, :closed), 0)
      n when n <= 97 -> random_genesis(w, actor)
      _ -> random_oddity(w, actor)
    end
  end

  # Delegations addressed to `actor` that were introduced by an operation it has seen.
  defp held(w, actor) do
    seen =
      for op <- w.ops, MapSet.member?(w.views[actor], op.id), d = delegation_of(op.body), do: d.id

    Enum.filter(w.pool, &(&1.audience == pub(w, actor) and &1.id in seen))
  end

  defp pick(list, fallback), do: if(list == [], do: fallback, else: Enum.random(list))

  defp random_cap(w, actor, wanted) do
    case :rand.uniform(100) do
      n when n <= 62 ->
        mine = held(w, actor)
        fitting = Enum.filter(mine, wanted)
        d = pick(fitting, pick(mine, nil))
        d && d.id

      n when n <= 76 ->
        d = pick(held(w, actor), nil)
        d && d.id

      n when n <= 84 ->
        # Addressed to the actor, whether or not it has seen the introduction.
        d = pick(Enum.filter(w.pool, &(&1.audience == pub(w, actor))), nil)
        d && d.id

      n when n <= 93 ->
        d = pick(w.pool, nil)
        d && d.id

      n when n <= 97 ->
        nil

      _ ->
        "no-such-cap"
    end
  end

  defp random_command(w, actor) do
    value = Enum.random(~w(v1 v2 v3))

    body =
      case :rand.uniform(100) do
        n when n <= 30 ->
          summary(value)

        n when n <= 50 ->
          description(value)

        n when n <= 62 ->
          {:post, [[{:messages, {:append, value}}, {:title, {:write, value}}]]}

        n when n <= 70 ->
          {:post, [[{:summary, {:write, value}}, {:description, {:write, value}}]]}

        n when n <= 88 ->
          {:set_title, [value]}

        n when n <= 91 ->
          {:nope, [value]}

        n when n <= 94 ->
          {:set_title, [value, value]}

        n when n <= 97 ->
          {:post, [[{:title, :bad}]]}

        _ ->
          :weird
      end

    {cmd, needed} = needs(body)

    wanted = fn d ->
      MapSet.member?(d.ops, cmd) and Enum.all?(needed, &MapSet.member?(d.roles, &1))
    end

    elem(author(w, actor, :command, body, cap: random_cap(w, actor, wanted)), 0)
  end

  defp needs({cmd, args} = _body) when is_list(args) do
    case Lattice.Replica.command_effects(Replica, cmd, args) do
      {:ok, effects} -> {cmd, mutation_roles(effects)}
      _ -> {cmd, []}
    end
  end

  defp needs(_), do: {nil, []}

  defp mutation_roles(effects) do
    effects
    |> Enum.map(fn {field, _} -> Replica.authority_role(field) end)
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq()
  end

  defp subset_of(set) do
    # Sorted: a set of atoms lists in atom-table order, which varies with what the VM loaded.
    list = set |> MapSet.to_list() |> Enum.sort()
    if chance(60), do: list, else: Enum.filter(list, fn _ -> chance(50) end)
  end

  defp random_grant(w, actor) do
    parent = pick(held(w, actor), pick(w.pool, nil))
    audience = Enum.random(@actors)

    opts =
      case parent do
        nil ->
          [ops: [:post]]

        %Delegation{} = p ->
          ops = subset_of(p.ops) ++ if(chance(6), do: [:nope], else: [])
          roles = subset_of(p.roles) ++ if(chance(4), do: [:mayor], else: [])
          expires = if chance(30), do: :rand.uniform(6) - 1, else: nil
          [ops: ops, roles: roles, parent: if(chance(95), do: p.id), expires: expires]
      end

    opts = if chance(4), do: [{:replica, "elsewhere"} | opts], else: opts
    d = deleg(w, actor, audience, opts)

    d =
      case :rand.uniform(100) do
        n when n <= 3 -> %{d | sig: :binary.copy(<<0>>, 64)}
        n when n <= 5 -> %{d | audience: pub(w, Enum.random(@actors))}
        _ -> d
      end

    elem(author(w, actor, :authority, {:grant, d}), 0)
  end

  defp random_transfer(w, actor) do
    role = Enum.random(@roles)
    mine = held(w, actor)

    holders =
      Enum.filter(@actors, fn a -> Enum.any?(held(w, a), &MapSet.member?(&1.roles, role)) end)

    actor = if chance(80), do: pick(holders, actor), else: actor
    mine = if actor in holders, do: held(w, actor), else: mine
    parent = pick(Enum.filter(mine, &MapSet.member?(&1.roles, role)), pick(mine, nil))
    to = Enum.random(@actors)

    d =
      deleg(w, actor, to,
        ops: Enum.random([[:post], [:post, :set_title], []]),
        roles: if(chance(95), do: [role], else: []),
        parent: parent && parent.id,
        expires: if(chance(15), do: :rand.uniform(6) - 1)
      )

    tick =
      if chance(96), do: :rand.uniform(6) - 1, else: Enum.random([-1, 18_446_744_073_709_551_616])

    elem(author(w, actor, :authority, {:transfer, role, d, tick}), 0)
  end

  defp random_succeed(w, actor) do
    role = Enum.random(@roles)
    actor = if chance(70), do: w.successors[role] || actor, else: actor
    ops = Enum.random([@commands, [:post]])

    proof =
      case :rand.uniform(100) do
        n when n <= 90 -> :rand.uniform(10) - 1
        n when n <= 95 -> -1
        _ -> :bogus
      end

    elem(succeed(w, actor, role, proof, ops: ops), 0)
  end

  defp random_heartbeat(w, actor) do
    tick = if chance(92), do: :rand.uniform(8) - 1, else: -1
    elem(author(w, actor, :authority, {:heartbeat, Enum.random(@roles), tick}), 0)
  end

  defp random_revoke(w, actor) do
    mine = Enum.filter(w.pool, &(&1.issuer == pub(w, actor)))

    id =
      case :rand.uniform(100) do
        n when n <= 60 -> pick(mine, pick(w.pool, %{id: "no-such-delegation"})).id
        n when n <= 95 -> pick(w.pool, %{id: "no-such-delegation"}).id
        _ -> "no-such-delegation"
      end

    elem(author(w, actor, :authority, {:revoke, id}), 0)
  end

  defp random_beacon(w, actor) do
    actor = if chance(75), do: "r", else: actor
    epoch = if chance(95), do: :rand.uniform(8) - 1, else: -1
    elem(author(w, actor, :authority, {:beacon, epoch}), 0)
  end

  defp random_genesis(w, actor) do
    actor = if chance(50), do: "r", else: actor
    policies = [{Enum.random(@roles), Enum.random(@actors), Enum.random([0, 1, 3])}]

    case :rand.uniform(4) do
      1 ->
        elem(genesis(w, actor: actor, policies: policies), 0)

      2 ->
        root_genesis = pick(Enum.filter(w.pool, &is_nil(&1.parent_id)), nil)

        if root_genesis,
          do: elem(author(w, actor, :authority, {:genesis, root_genesis, %{}}), 0),
          else: w

      3 ->
        parent = pick(held(w, actor), nil)
        d = deleg(w, actor, actor, roles: [:clerk], ops: [:post], parent: parent && parent.id)
        elem(author(w, actor, :authority, {:genesis, d, %{}}), 0)

      4 ->
        elem(genesis(w, actor: actor, roles: [Enum.random(@roles)], policies: policies), 0)
    end
  end

  defp random_oddity(w, actor) do
    case :rand.uniform(3) do
      1 -> elem(author(w, actor, :inbox, {:request, "ref", {:set_title, ["x"]}}), 0)
      2 -> elem(author(w, actor, :authority, {:unknown_body, 1}), 0)
      3 -> elem(author(w, actor, :command, {:set_title, ["dangling"]}, deps: ["absent-dep"]), 0)
    end
  end

  # --- Export -------------------------------------------------------------

  @doc "Every case, hand-written first, with BEAM's verdicts."
  def build do
    ordered =
      for {name, scenario} <- scenarios(), {label, w} <- both_orders(scenario) do
        {"#{name} (#{label})", w, nil}
      end

    fixed = for {name, scenario} <- fixed_cases(), do: {name, scenario.(), nil}
    generated = for i <- 1..@generated, do: generated_case(i)

    for {name, w, frontier} <- ordered ++ fixed ++ generated, do: export(name, w, frontier)
  end

  defp both_orders(scenario) do
    variants = Stream.map(0..200, scenario)
    {w1, _, _} = Enum.find(variants, fn {_, x, y} -> x < y end)
    {w2, _, _} = Enum.find(variants, fn {_, x, y} -> x > y end)
    [{"first id lower", w1}, {"first id higher", w2}]
  end

  defp export(name, w, frontier) do
    log = Log.from_ops(w.replica, Map.new(w.ops, &{&1.id, &1}))
    names = names(w)
    {analysis, beacons, acquisitions} = Authority.analyze_with_records(Replica, log)

    %{
      "name" => name,
      "ops" => w.ops |> Enum.reverse() |> Enum.map(&export_op(&1, w, names)),
      "frontier" => frontier && Enum.map(frontier, &names.op.(&1)),
      "expect" => %{
        "order" => log |> Log.topo_ops() |> Enum.map(&names.op.(&1.id)),
        "reasons" =>
          analysis.reasons
          |> Enum.map(fn {id, reason} -> [names.op.(id), Atom.to_string(reason)] end)
          |> Enum.sort(),
        "holders" => for(role <- @roles, do: [role, names.key.(analysis.holders[role])]),
        "acquisitions" =>
          for(role <- @roles, do: [role, Enum.map(acquisitions[role], &names.op.(&1.op_id))]),
        "beacons" => Enum.map(beacons, &[names.op.(&1.op_id), &1.epoch]),
        "state" => state(log, frontier, names)
      }
    }
  end

  defp state(full, frontier, names) do
    shown =
      if frontier,
        do: Lattice.state_at(Replica, full, frontier),
        else: Lattice.state(Replica, full)

    log =
      if frontier do
        reachable = Lattice.Dag.reachable(Log.ops(full), frontier)
        Log.from_ops(full.replica, Map.take(Log.ops(full), MapSet.to_list(reachable)))
      else
        full
      end

    quarantine = Authority.quarantine(Replica, log)
    {crdts, _} = Reduce.reduce_crdts(Replica, log, quarantine: quarantine)

    for [field, kind] <- fields() do
      key = String.to_existing_atom(field)

      value =
        case kind do
          "lww" ->
            shown[key]

          "causal_list" ->
            entries = CausalList.entries(crdts[key])
            true = Enum.map(entries, & &1.value) == shown[key]
            Enum.map(entries, &[names.element.(&1.id), &1.value])
        end

      [field, value]
    end
  end

  # Renaming. Operation ids become ranks in byte order, so order is kept.
  defp names(w) do
    op_names =
      w.ops
      |> Enum.map(& &1.id)
      |> Enum.sort()
      |> Enum.with_index()
      |> Map.new(fn {id, i} -> {id, "op" <> String.pad_leading(Integer.to_string(i), 3, "0")} end)

    delegs =
      w.ops
      |> Enum.reverse()
      |> Enum.flat_map(fn op -> if d = delegation_of(op.body), do: [d.id], else: [] end)
      |> Enum.uniq()
      |> Enum.with_index()
      |> Map.new(fn {id, i} -> {id, "d#{i}"} end)

    keys = Map.new(w.ids, fn {actor, identity} -> {identity.pub, actor} end)
    op = fn id -> Map.get(op_names, id, "zz:" <> id) end

    %{
      op: op,
      deleg: fn id -> id && Map.get(delegs, id, "x:" <> id) end,
      key: fn key -> key && Map.fetch!(keys, key) end,
      element: fn id ->
        case String.split(id, "#effect:") do
          [op_id] -> op.(op_id)
          [op_id, index] -> op.(op_id) <> "#effect:" <> index
        end
      end
    }
  end

  defp export_op(%Op{} = op, w, names) do
    {cmd, status, needed, effects} = command_facts(op)

    %{
      "id" => names.op.(op.id),
      "deps" => Enum.map(op.deps, names.op),
      "author" => names.key.(op.author),
      "kind" => Atom.to_string(op.kind),
      "cap" => names.deleg.(op.cap),
      "body" => if(op.kind == :authority, do: export_body(op.body, w, names), else: ["other"]),
      "cmd" => cmd,
      "status" => status,
      "roles_needed" => needed,
      "effects" => effects
    }
  end

  defp command_facts(%Op{kind: :command, body: {cmd, args}}) when is_list(args) do
    case Replica.command_body(cmd, args) do
      {:ok, _} ->
        case Lattice.Replica.command_effects(Replica, cmd, args) do
          {:ok, effects} ->
            needed = effects |> mutation_roles() |> Enum.map(&Atom.to_string/1)
            {Atom.to_string(cmd), "ok", needed, Enum.map(effects, &export_effect/1)}

          {:error, _} ->
            {Atom.to_string(cmd), "malformed_effects", [], []}
        end

      {:error, {:bad_arity, _, _}} ->
        {Atom.to_string(cmd), "bad_arity", [], []}

      {:error, {:unknown_command, _}} ->
        {Atom.to_string(cmd), "unknown", [], []}
    end
  end

  defp command_facts(%Op{kind: :command}), do: {"", "malformed_body", [], []}
  defp command_facts(_), do: {"", "ok", [], []}

  defp export_effect({field, {kind, value}}) when kind in [:write, :append] and is_binary(value),
    do: [Atom.to_string(field), Atom.to_string(kind), value]

  defp export_body(body, w, names) do
    d = fn delegation -> export_delegation(delegation, w, names) end

    case body do
      {:genesis, %Delegation{} = g, policies} ->
        ["genesis", d.(g), policies |> Enum.map(&export_policy(&1, names)) |> Enum.sort()]

      {:grant, %Delegation{} = g} ->
        ["grant", d.(g)]

      {:transfer, role, %Delegation{} = g, tick} ->
        ["transfer", Atom.to_string(role), d.(g), tick(tick)]

      {:succeed, role, %Delegation{} = g, proof} ->
        ["succeed", Atom.to_string(role), d.(g), proof(proof)]

      {:revoke, id} ->
        ["revoke", names.deleg.(id)]

      {:heartbeat, role, tick} ->
        ["heartbeat", Atom.to_string(role), tick(tick)]

      {:beacon, epoch} ->
        ["beacon", if(is_integer(epoch) and epoch >= 0, do: epoch)]

      _ ->
        ["other"]
    end
  end

  defp tick(tick), do: if(Authority.valid_tick?(tick), do: tick, else: "bad")

  defp proof(proof) when is_integer(proof), do: tick(proof)
  defp proof(_), do: "other"

  defp export_policy({role, policy}, names) do
    dormant =
      case Map.fetch(policy, :dormant_ticks) do
        :error -> "absent"
        {:ok, n} when is_integer(n) and n >= 0 -> n
        {:ok, _} -> "nonint"
      end

    [Atom.to_string(role), names.key.(Map.get(policy, :successor)), dormant]
  end

  defp export_delegation(%Delegation{} = d, w, names) do
    commitment = Authority.replica_commitment(w.replica)

    aud_root =
      not w.bound? or
        Authority.replica_commitment(Authority.bind_replica("probe", d.audience)) == commitment

    %{
      "id" => names.deleg.(d.id),
      "sig_ok" => Delegation.valid_sig?(d),
      "replica_ok" => d.replica == w.replica,
      "aud_root" => aud_root,
      "issuer" => names.key.(d.issuer),
      "audience" => names.key.(d.audience),
      "parent" => names.deleg.(d.parent_id),
      "ops" => d.ops |> Enum.map(&Atom.to_string/1) |> Enum.sort(),
      "roles" => d.roles |> Enum.map(&Atom.to_string/1) |> Enum.sort(),
      "live" => d.live,
      "expires" => d.expires_epoch
    }
  end

  # --- File format --------------------------------------------------------

  def render(cases) do
    lines = Enum.map_join(cases, ",\n", &case_line/1)

    ~s({"version": 1, "roles": #{Jason.encode!(roles())}, "fields": #{Jason.encode!(fields())}, ) <>
      ~s("cases": [\n) <> lines <> "\n]}\n"
  end

  def write!(cases) do
    File.mkdir_p!(Path.dirname(path()))
    File.write!(path(), render(cases))
  end

  def read!, do: path() |> File.read!() |> Jason.decode!()

  # Fixed key order keeps the committed file stable across Jason versions.
  defp case_line(c) do
    ops =
      Enum.map_join(
        c["ops"],
        ",\n  ",
        &ordered_json(&1, ~w(id deps author kind cap body cmd status roles_needed effects))
      )

    expect = ordered_json(c["expect"], ~w(order reasons holders acquisitions beacons state))

    ~s({"name": #{Jason.encode!(c["name"])}, "frontier": #{Jason.encode!(c["frontier"])}, ) <>
      ~s("ops": [\n  #{ops}],\n "expect": #{expect}})
  end

  defp ordered_json(%{} = map, keys) do
    "{" <> Enum.map_join(keys, ", ", &(~s("#{&1}": ) <> json(Map.fetch!(map, &1)))) <> "}"
  end

  @delegation_keys ~w(id sig_ok replica_ok aud_root issuer audience parent ops roles live expires)
  defp json(%{} = map), do: ordered_json(map, @delegation_keys)
  defp json(list) when is_list(list), do: "[" <> Enum.map_join(list, ",", &json/1) <> "]"

  defp json(atom) when is_atom(atom) and atom not in [nil, true, false],
    do: json(Atom.to_string(atom))

  defp json(scalar), do: Jason.encode!(scalar)
end
