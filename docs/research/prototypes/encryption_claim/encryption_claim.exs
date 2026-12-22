# Throwaway research prototype for docs/research/encryption_claim.md. NOT CRYPTOGRAPHY.
#
# `Seal` is a labelled, padded envelope. "Holding a key" means listing its name. It stands
# in for real encryption so the unmodified Lattice judge can be run over what each party
# could read. Run from apps/lattice_core; the exact command is in the document.
#
# ENCRYPTION_CLAIM_MUTANT=no_seal seals nothing; =all_keys lets every party open everything.
# Both must make tests fail. They show the assertions depend on sealing and on missing keys.

defmodule EncryptionClaim.Seal do
  @magic "SEALED/"
  @pad 1024
  @mutant System.get_env("ENCRYPTION_CLAIM_MUTANT", "none")

  def mutant, do: @mutant

  def seal(term, key) when byte_size(key) == 2 do
    plain = :erlang.term_to_binary(term, [:deterministic])
    size = byte_size(plain)
    padded = (div(size + 4, @pad) + 1) * @pad
    fill = :binary.copy(<<0>>, padded - size - 4)
    # The unique integer plays the part of a random nonce: equal plaintexts seal differently.
    nonce = System.unique_integer([:positive])
    @magic <> key <> <<nonce::64, size::32>> <> plain <> fill
  end

  def garbage(key), do: @magic <> key <> <<0::64, 4::32>> <> "junk"

  def sealed?(@magic <> _), do: true
  def sealed?(_), do: false

  # {:ok, term} | :no_key | :undecipherable
  def open(@magic <> <<key::binary-size(2), _::64, size::32, rest::binary>>, keys) do
    if key in keys or @mutant == "all_keys" do
      try do
        {:ok, rest |> binary_part(0, size) |> :erlang.binary_to_term()}
      rescue
        ArgumentError -> :undecipherable
      end
    else
      :no_key
    end
  end
end

defmodule EncryptionClaim.Harness do
  alias EncryptionClaim.Seal
  alias Lattice.{Authority, Log, Sim}
  alias Lattice.Authority.Delegation

  @realms ~w(root alice bob)
  # Argument positions sealed in :fields mode, by {command, arity}. :titles adds both thread titles.
  @fields %{{:post, 1} => 0, {:author_edit, 3} => 2, {:create_space, 1} => 0}
  @titles Map.merge(@fields, %{{:create_thread, 1} => 0, {:create_thread, 2} => 1})

  # step: {label, realm, kind, key, fn ctx -> {body, cap} end}. Each step is authored on that
  # realm's real log and synced to the others, so histories are causally linear.
  def play(module, steps, mode) do
    sim = Sim.new(module, "proto", @realms, seed: "encryption-claim")
    replica = Authority.bind_replica("proto", Sim.identity(sim, "root").pub)
    logs = Map.new(sim.logs, fn {id, _} -> {id, Log.new(replica)} end)
    sim = %{sim | replica: replica, logs: logs}

    Enum.reduce(steps, %{module: module, sim: sim, ids: %{}}, fn {label, by, kind, key, build},
                                                                 ctx ->
      {body, cap} = build.(ctx)
      {sim, op} = Sim.append(ctx.sim, by, kind, dress(mode, kind, body, key), cap: cap)
      %{ctx | sim: Sim.sync_all(sim), ids: Map.put(ctx.ids, label, op.id)}
    end)
  end

  defp dress(mode, kind, body, key) do
    if Seal.mutant() == "no_seal", do: body, else: seal_as(mode, kind, body, key)
  end

  defp seal_as(:bodies, :command, body, key), do: Seal.seal(body, key)
  defp seal_as(:authority, :authority, body, key), do: Seal.seal(body, key)
  defp seal_as(:both, _kind, body, key), do: Seal.seal(body, key)

  defp seal_as(mode, :command, {cmd, args}, key) when mode in [:fields, :titles] do
    positions = if mode == :fields, do: @fields, else: @titles

    case positions[{cmd, length(args)}] do
      nil -> {cmd, args}
      at -> {cmd, List.update_at(args, at, &Base.encode64(Seal.seal(&1, key)))}
    end
  end

  defp seal_as(_mode, _kind, body, _key), do: body

  # What a party holding `keys` hands to the judge: same ops, same ids, readable bodies opened.
  def view(%Log{} = log, keys) do
    ops =
      Map.new(Log.ops(log), fn {id, op} ->
        with true <- Seal.sealed?(op.body), {:ok, body} <- Seal.open(op.body, keys) do
          {id, %{op | body: body}}
        else
          _ -> {id, op}
        end
      end)

    Log.from_ops(log.replica, ops)
  end

  def log(ctx), do: Sim.log(ctx.sim, "bob")
  def view_of(ctx, keys), do: view(log(ctx), keys)
  def analyze(ctx, keys), do: Authority.analyze(ctx.module, view_of(ctx, keys))
  def state(ctx, keys), do: Lattice.state(ctx.module, view_of(ctx, keys))

  # State for display: sealed fields opened, op ids replaced by labels, so that histories whose
  # ids differ can be compared in full.
  def shown(ctx, keys) do
    labels = Map.new(ctx.ids, fn {label, id} -> {id, label} end)
    show(state(ctx, keys), labels, keys)
  end

  defp show(%{} = map, labels, keys),
    do: Map.new(map, fn {k, v} -> {show(k, labels, keys), show(v, labels, keys)} end)

  defp show(list, labels, keys) when is_list(list), do: Enum.map(list, &show(&1, labels, keys))

  defp show(text, labels, keys) when is_binary(text) do
    with {:ok, raw} <- Base.decode64(text), true <- Seal.sealed?(raw) do
      case Seal.open(raw, keys) do
        {:ok, plain} -> plain
        reason -> reason
      end
    else
      _ -> Map.get(labels, text, text)
    end
  end

  defp show(other, _labels, _keys), do: other

  def body(ctx, label) do
    {:ok, op} = Log.fetch(log(ctx), ctx.ids[label])
    op.body
  end

  def field_sealed?(text), do: Seal.sealed?(Base.decode64!(text))

  # Verdicts by label, so histories whose op ids differ can be compared.
  def verdicts(ctx, keys) do
    reasons = analyze(ctx, keys).reasons
    Map.new(ctx.ids, fn {label, id} -> {label, Map.get(reasons, id, :honored)} end)
  end

  # The op's signed fields without the ciphertext itself, with op ids replaced by labels.
  def shape(ctx, label) do
    labels = Map.new(ctx.ids, fn {label, id} -> {id, label} end)
    {:ok, op} = Log.fetch(log(ctx), ctx.ids[label])

    {op.author, op.kind, op.cap, Enum.map(op.deps, &labels[&1]), Seal.sealed?(op.body),
     byte_size(op.body)}
  end

  def pub(ctx, realm), do: Sim.identity(ctx.sim, realm).pub

  def root_deleg(ctx) do
    ops = Enum.map(ctx.module.__lattice_commands__(), &elem(&1, 0))

    Delegation.genesis(Sim.identity(ctx.sim, "root"), ctx.sim.replica,
      ops: ops,
      roles: [:moderator] ++ if(ctx.module == Treehouse.Space, do: [:admin], else: [])
    )
  end

  def deleg(ctx, from, to, opts \\ []) do
    parent = Keyword.get_lazy(opts, :parent, fn -> root_deleg(ctx) end)

    Delegation.new(Sim.identity(ctx.sim, from), ctx.sim.replica, pub(ctx, to),
      ops: Keyword.get(opts, :ops, [:post, :author_edit]),
      roles: Keyword.get(opts, :roles, []),
      parent_id: parent.id
    )
  end

  # Common steps.
  def genesis(key),
    do: {:genesis, "root", :authority, key, &{{:genesis, root_deleg(&1), %{}}, nil}}

  def grant(label, to, key),
    do: {label, "root", :authority, key, &{{:grant, deleg(&1, "root", to)}, nil}}

  def root_cmd(label, key, build),
    do: {label, "root", :command, key, &{build.(&1), root_deleg(&1).id}}

  def post(label, by, key, text),
    do: {label, by, :command, key, &{{:post, [text]}, deleg(&1, "root", by).id}}

  def revoke(label, of, key),
    do: {label, "root", :authority, key, &{{:revoke, deleg(&1, "root", of).id}, nil}}
end

ExUnit.start(max_cases: 1, seed: 0, trace: true)

defmodule EncryptionClaimTest do
  use ExUnit.Case, async: false
  import EncryptionClaim.Harness

  alias EncryptionClaim.Seal
  alias Lattice.{Authority, Dag, Log, Op, Sim, Sync}
  alias Lattice.Carrier.Wire
  alias Treehouse.Thread, as: TThread

  @all ~w(k1 k2)
  @joiner ~w(k2)
  @none []

  # Every kind of judgement in one history; the first half is sealed under k1.
  defp thread_history do
    [
      genesis("k1"),
      root_cmd(:create, "k1", fn _ -> {:create_thread, ["Title"]} end),
      grant(:grant_alice, "alice", "k1"),
      grant(:grant_bob, "bob", "k1"),
      post(:post_a, "alice", "k1", "one"),
      {:edit_ok, "alice", :command, "k1",
       &{{:author_edit, [&1.ids.post_a, &1.ids.post_a, "one, edited"]},
        deleg(&1, "root", "alice").id}},
      revoke(:revoke_alice, "alice", "k1"),
      post(:post_after_revoke, "alice", "k1", "refused"),
      root_cmd(:edit_wrong_author, "k2", &{:author_edit, [&1.ids.post_a, &1.ids.post_a, "x"]}),
      post(:post_b, "bob", "k2", "two"),
      root_cmd(:mod_tombstone, "k2", &{:moderator_tombstone, [&1.ids.post_b, &1.ids.post_b]}),
      root_cmd(:archive, "k1", fn _ -> {:archive_thread, []} end),
      post(:post_after_archive, "bob", "k2", "refused too")
    ]
  end

  test "01 envelope: relay checks, DAG and sync need no key; tampering is caught" do
    ctx = play(TThread, thread_history(), :both)
    ops = Log.topo_ops(log(ctx))
    assert Enum.all?(ops, &Seal.sealed?(&1.body))
    assert Enum.all?(ops, &Op.valid?/1)

    # Real wire codec and real relay-side delivery, no key anywhere.
    decoded =
      Enum.map(ops, fn op ->
        {:ok, frame} = Wire.encode_op_checked(op)
        {:ok, op} = Wire.decode_op(frame)
        op
      end)

    {relay, report} = Sync.deliver(Log.new(ctx.sim.replica), Enum.reverse(decoded))
    assert length(report.accepted) == length(ops)
    assert Log.frontier(relay) == Log.frontier(log(ctx))
    assert Dag.topo_sort(Log.ops(relay)) == ops
    assert Dag.heights(Log.ops(relay)) == Dag.heights(Log.ops(view_of(ctx, @all)))

    tampered = %{hd(ops) | body: Seal.garbage("k1")}
    assert {:quarantined, _, :bad_signature} = Log.accept(Log.new(ctx.sim.replica), tampered)

    # The alternative, signing the plaintext, takes the check away from the relay.
    [first | _] = Log.topo_ops(log(play(TThread, thread_history(), :plain)))
    swapped = %{first | body: Seal.seal(first.body, "k1")}
    assert {:quarantined, _, :bad_signature} = Log.accept(Log.new(ctx.sim.replica), swapped)
  end

  test "02 control: with every key, sealed history judges and reduces like the plaintext one" do
    plain = play(TThread, thread_history(), :plain)
    expected = verdicts(plain, @none)

    assert expected.post_after_revoke == :revoked_capability
    assert expected.edit_wrong_author == :application_wrong_author
    assert expected.post_after_archive == :application_archived_thread
    assert Enum.count(expected, fn {_, v} -> v == :honored end) == 10

    for mode <- [:bodies, :authority, :both] do
      sealed = play(TThread, thread_history(), mode)
      assert Seal.sealed?(body(sealed, if(mode == :authority, do: :genesis, else: :post_a)))
      assert verdicts(sealed, @all) == expected
      assert shown(sealed, @all) == shown(plain, @none)
    end
  end

  test "03 the judge itself is not unchanged: raw sealed ops do not judge at all" do
    ctx = play(TThread, thread_history(), :both)
    # Raw log, no view at all.
    assert Authority.root(log(ctx)) == nil
    refute :honored in Map.values(Map.take(verdicts(ctx, @none), [:create, :post_a, :post_b]))
  end

  # Authority with a succession policy, a heartbeat and two refused authority ops.
  defp governed_history do
    policy = fn ctx -> %{moderator: %{successor: pub(ctx, "bob"), dormant_ticks: 5}} end

    succeed = fn ctx ->
      bob = Sim.identity(ctx.sim, "bob")

      d =
        Lattice.Authority.Delegation.new(bob, ctx.sim.replica, bob.pub,
          ops: [:archive_thread],
          roles: [:moderator]
        )

      {{:succeed, :moderator, d, 6}, nil}
    end

    [
      {:genesis, "root", :authority, "k1", &{{:genesis, root_deleg(&1), policy.(&1)}, nil}},
      grant(:grant_alice, "alice", "k1"),
      {:beat, "root", :authority, "k1", fn _ -> {{:heartbeat, :moderator, 4}, nil} end},
      {:bad_revoke, "bob", :authority, "k1", &{{:revoke, deleg(&1, "root", "alice").id}, nil}},
      {:early_claim, "bob", :authority, "k1", succeed},
      post(:post, "alice", "k1", "hello"),
      revoke(:revoke_alice, "alice", "k1")
    ]
  end

  test "04 refutation attempt: bodies sealed, authority clear, keyless party judges authority" do
    ctx = play(TThread, governed_history(), :bodies)
    member = analyze(ctx, @all)
    keyless = analyze(ctx, @none)

    # The keyless party really is keyless: it cannot judge the command.
    assert Seal.sealed?(body(ctx, :post))
    assert verdicts(ctx, @none).post == :malformed_command

    # Not vacuous: there is a policy, and two authority ops are refused for different reasons.
    # :premature_succession depends on the policy and on the heartbeat (6 < 4 + 5).
    assert %{moderator: %{dormant_ticks: 5}} = keyless.policies
    assert verdicts(ctx, @none).bad_revoke == :unauthorized_revoke
    assert verdicts(ctx, @none).early_claim == :premature_succession

    assert Authority.root(view_of(ctx, @none)) == pub(ctx, "root")
    assert keyless.holders == member.holders
    assert keyless.holder_epochs == member.holder_epochs
    assert keyless.policies == member.policies

    authority_ids = for {id, %{kind: :authority}} <- Log.ops(log(ctx)), do: id
    assert Map.take(keyless.reasons, authority_ids) == Map.take(member.reasons, authority_ids)
    assert Authority.revoked?(log(ctx), deleg(ctx, "root", "alice").id)

    # A tombstone is judged by kind, author and root only, so even its body can be opaque.
    for {by, obeyed} <- [{"root", true}, {"bob", false}] do
      {sim, op} = Sim.append(ctx.sim, by, :tombstone, Seal.seal({:tombstone, "end"}, "k1"))
      log = Sim.log(sim, by)
      assert Authority.tombstoned?(view(log, @none)) == obeyed

      assert Authority.analyze(TThread, view(log, @none)).reasons[op.id] ==
               if(obeyed, do: nil, else: :unauthorized_tombstone)
    end
  end

  defp archived(second) do
    [
      genesis("k1"),
      root_cmd(:hidden, "k1", fn _ -> second end),
      root_cmd(:post, "k2", fn _ -> {:post, ["hello"]} end)
    ]
  end

  test "05 counterexample, bodies sealed: 3 ops, both parties can read the disputed post" do
    ctx = play(TThread, archived({:archive_thread, []}), :bodies)
    assert verdicts(ctx, @all).post == :application_archived_thread
    assert verdicts(ctx, @joiner).post == :honored
    assert state(ctx, @all).posts == []
    assert state(ctx, @joiner).posts == ["hello"]
  end

  test "06 the fields outside the ciphertext do not settle 05: same shape, opposite verdicts" do
    archive = play(TThread, archived({:archive_thread, []}), :bodies)
    chat = play(TThread, archived({:post, ["hi"]}), :bodies)

    assert Seal.sealed?(body(archive, :hidden))
    assert shape(archive, :hidden) == shape(chat, :hidden)
    assert verdicts(archive, @all).post == :application_archived_thread
    assert verdicts(chat, @all).post == :honored
  end

  test "07 delegations sealed: a joiner without the genesis key has no root" do
    ctx = play(TThread, [genesis("k1"), root_cmd(:post, "k2", fn _ -> {:post, ["x"]} end)], :both)
    assert verdicts(ctx, @all).post == :honored
    assert verdicts(ctx, @joiner).post == :no_capability
    assert Authority.root(view_of(ctx, @joiner)) == nil

    # The root's kill switch is not obeyed either.
    {sim, _op} = Sim.append(ctx.sim, "root", :tombstone, {:tombstone, "end"})
    log = Sim.log(sim, "root")
    assert Authority.tombstoned?(view(log, @all))
    refute Authority.tombstoned?(view(log, @joiner))
  end

  defp revoked(hidden) do
    [
      genesis("k2"),
      grant(:grant, "alice", "k2"),
      {:hidden, "root", :authority, "k1", hidden},
      post(:post, "alice", "k2", "hello")
    ]
  end

  test "08 delegations sealed, unsafe direction: a hidden revoke lets a removed author through" do
    revoke = play(TThread, revoked(&{{:revoke, deleg(&1, "root", "alice").id}, nil}), :both)
    beat = play(TThread, revoked(fn _ -> {{:heartbeat, :moderator, 1}, nil} end), :both)

    assert verdicts(revoke, @all).post == :revoked_capability
    assert verdicts(revoke, @joiner).post == :honored
    assert state(revoke, @joiner).posts == ["hello"]
    # Nothing reports the gap: the unreadable authority op is not quarantined.
    assert verdicts(revoke, @joiner).hidden == :honored

    assert Seal.sealed?(body(revoke, :hidden))
    assert shape(revoke, :hidden) == shape(beat, :hidden)
    assert verdicts(beat, @all).post == :honored
  end

  test "09 delegations sealed: role holder and authoritative state split" do
    transfer = fn ctx ->
      d = deleg(ctx, "root", "alice", ops: [:lock, :unlock], roles: [:moderator])
      {{:transfer, :moderator, d, 0}, nil}
    end

    lock = fn ctx ->
      {{:lock, []}, deleg(ctx, "root", "alice", ops: [:lock, :unlock], roles: [:moderator]).id}
    end

    steps = [
      genesis("k2"),
      {:transfer, "root", :authority, "k1", transfer},
      {:lock, "alice", :command, "k2", lock}
    ]

    ctx = play(Lattice.Demo.Thread, steps, :both)
    assert analyze(ctx, @all).holders.moderator == pub(ctx, "alice")
    assert analyze(ctx, @joiner).holders.moderator == pub(ctx, "root")
    assert state(ctx, @all).locked? == true
    assert state(ctx, @joiner).locked? == false
  end

  test "10 refutation attempt: given the old keys, a joiner agrees on verdicts and state" do
    ctx = play(TThread, thread_history(), :both)
    refute verdicts(ctx, @joiner) == verdicts(ctx, @all)

    # The joiner starts from an empty log, syncs, then receives k1.
    {_, joiner, _} = Sync.reconcile(log(ctx), Log.new(ctx.sim.replica))
    late = Authority.analyze(TThread, view(joiner, ["k2", "k1"]))
    assert late == analyze(ctx, @all)
    assert Lattice.state(TThread, view(joiner, ["k2", "k1"])) == state(ctx, @all)
  end

  test "11 removed member: agrees while authority is clear, splits silently when it is sealed" do
    steps = [
      genesis("k1"),
      grant(:grant, "alice", "k1"),
      revoke(:revoke, "alice", "k2"),
      post(:post, "alice", "k1", "still here?")
    ]

    clear = play(TThread, steps, :bodies)
    sealed = play(TThread, steps, :both)
    removed = ["k1"]
    assert verdicts(clear, removed).post == :revoked_capability
    assert verdicts(sealed, @all).post == :revoked_capability
    assert verdicts(sealed, removed).post == :honored
  end

  test "12 field sealing on Treehouse.Thread: unmodified judge, no key, plaintext verdicts" do
    plain = play(TThread, thread_history(), :plain)

    for mode <- [:fields, :titles] do
      ctx = play(TThread, thread_history(), mode)

      # The intended fields hold ciphertext.
      assert {:post, [text]} = body(ctx, :post_a)
      assert {:author_edit, [_, _, edit]} = body(ctx, :edit_ok)
      assert {:create_thread, [title]} = body(ctx, :create)
      assert field_sealed?(text) and field_sealed?(edit)
      assert title == "Title" == (mode == :fields)

      assert verdicts(ctx, @none) == verdicts(plain, @none)
      assert verdicts(ctx, @none).edit_ok == :honored

      # The log needs no opening, so key possession cannot change the judge's input.
      assert view_of(ctx, @none) == view_of(ctx, @all)
      assert Enum.all?(Log.topo_ops(log(ctx)), &match?({:ok, _}, Wire.encode_op_checked(&1)))

      # Whole state equals plaintext once displayed; without k1 the text stays closed.
      assert shown(ctx, @all) == shown(plain, @none)
      assert shown(plain, @none).posts == ["one, edited"]
      assert shown(ctx, @joiner).posts == [:no_key]
    end
  end

  defp space_history do
    accept = fn ctx ->
      invite = {:issue_invitation, [Base.encode64(pub(ctx, "alice")), ["replica:t1"]]}
      {:ok, op} = Log.fetch(log(ctx), ctx.ids.invite)
      alice = Sim.identity(ctx.sim, "alice")
      sig = Treehouse.Invitation.accept(alice, ctx.sim.replica, %{op | body: invite})
      {:admit_member, [op.id, Base.encode64(alice.pub), "member", sig]}
    end

    [
      genesis("k1"),
      root_cmd(:space, "k1", fn _ -> {:create_space, ["Tree"]} end),
      root_cmd(:thread, "k1", fn _ -> {:create_thread, ["replica:t1", "Title"]} end),
      root_cmd(
        :invite,
        "k2",
        &{:issue_invitation, [Base.encode64(pub(&1, "alice")), ["replica:t1"]]}
      ),
      root_cmd(:admit, "k2", accept),
      root_cmd(:late_thread, "k2", fn _ -> {:create_thread, ["replica:t2", "Later"]} end),
      root_cmd(:readmit, "k2", accept)
    ]
  end

  test "13 Treehouse.Space: whole-body sealing splits an invitation, sealing the name does not" do
    plain = play(Treehouse.Space, space_history(), :plain)
    expected = verdicts(plain, @none)
    assert expected.admit == :honored
    assert expected.readmit == :application_invalid_invitation

    bodies = play(Treehouse.Space, space_history(), :bodies)
    assert verdicts(bodies, @all) == expected
    assert verdicts(bodies, @joiner).invite == :application_invalid_invitation

    fields = play(Treehouse.Space, space_history(), :fields)
    assert {:create_space, [name]} = body(fields, :space)
    assert field_sealed?(name)
    assert verdicts(fields, @none) == expected
    assert shown(fields, @all) == shown(plain, @none)
    assert shown(fields, @joiner).name == :no_key
  end

  test "14 limit of field sealing: values the reducer compares cannot be sealed" do
    who = fn cmd, key ->
      root_cmd(cmd, "k1", fn _ -> {cmd, [Base.encode64(Seal.seal("alice", key))]} end)
    end

    ctx =
      play(Lattice.Demo.Thread, [genesis("k1"), who.(:join, "k1"), who.(:leave, "k1")], :plain)

    assert length(state(ctx, @all).participants) == 1

    plain = fn cmd -> root_cmd(cmd, "k1", fn _ -> {cmd, ["alice"]} end) end
    ctx = play(Lattice.Demo.Thread, [genesis("k1"), plain.(:join), plain.(:leave)], :plain)
    assert state(ctx, @all).participants == []
  end

  test "15 a member can author ciphertext nobody can open" do
    bad = root_cmd(:bad, "k2", fn _ -> Seal.garbage("k2") end)
    whole = play(TThread, [genesis("k1"), bad], :plain)
    assert verdicts(whole, @all).bad == :malformed_command

    field = root_cmd(:bad, "k2", fn _ -> {:post, [Base.encode64(Seal.garbage("k2"))]} end)
    fields = play(TThread, [genesis("k1"), field], :plain)
    assert verdicts(fields, @all).bad == :honored
    assert verdicts(fields, @none).bad == :honored
  end

  test "16 a sealed delegation is still guessable from the clear cap field" do
    ctx =
      play(
        TThread,
        [genesis("k1"), grant(:g, "alice", "k1"), post(:p, "alice", "k1", "x")],
        :both
      )

    {:ok, post} = Log.fetch(log(ctx), ctx.ids.p)
    root = pub(ctx, "root")

    # The relay knows the public keys and the product's command names, and holds no key.
    guesses =
      for parent <- [nil, root_deleg(ctx).id],
          audience <- Enum.map(~w(root alice bob), &pub(ctx, &1)),
          ops <- [[:post], [:post, :author_edit]] do
        bytes =
          Lattice.Canonical.delegation_bytes(
            ctx.sim.replica,
            root,
            audience,
            parent,
            ops,
            [],
            false
          )

        {Base.url_encode64(:crypto.hash(:sha256, bytes), padding: false), {audience, ops}}
      end

    assert Seal.sealed?(body(ctx, :g))
    assert {_, {audience, [:post, :author_edit]}} = List.keyfind(guesses, post.cap, 0)
    assert audience == pub(ctx, "alice")
  end

  test "17 opened ops no longer verify, and one judge path re-verifies them" do
    ctx = play(TThread, thread_history(), :both)
    refute Enum.any?(Log.ops(view_of(ctx, @all)), fn {_, op} -> Op.valid?(op) end)

    root = Sim.identity(ctx.sim, "root")
    nonce = Base.url_encode64(:crypto.hash(:sha256, "nonce"), padding: false)

    {:ok, %{replica: replica, pending: [genesis, _name]}} =
      Treehouse.Space.prepare_bounded_creation(root, "replica:treehouse:space:" <> nonce, "S")

    log = Log.append!(Log.new(replica), genesis)
    assert {:error, :continuation_not_configured} = Authority.continuation_profile(log)

    sealed = Op.new(root, replica, [], :authority, Seal.seal(genesis.body, "k1"))
    opened = view(Log.append!(Log.new(replica), sealed), @all)
    assert Authority.root(opened) == root.pub
    assert {:error, :invalid_verified_history} = Authority.continuation_profile(opened)
  end

  test "18 key records need new rules: today's judge ignores unknown authority bodies" do
    record = fn _ -> {{:key_epoch, 2, "wrapped keys"}, nil} end

    ctx = play(TThread, [genesis("k1"), {:record, "bob", :authority, "k1", record}], :plain)
    # bob holds no delegation, yet the record is not quarantined.
    assert verdicts(ctx, @none).record == :honored

    bob = Sim.identity(ctx.sim, "bob")
    body = {:key_epoch, 2, "wrapped keys"}
    assert {:error, :unknown_atom} = Op.authored(bob, ctx.sim.replica, [], :authority, body)
  end

  test "19 rotation cannot follow single op verdicts: check the whole chain" do
    child = fn ctx -> deleg(ctx, "alice", "bob", parent: deleg(ctx, "root", "alice")) end

    steps = [
      genesis("k1"),
      grant(:grant, "alice", "k1"),
      revoke(:revoke, "alice", "k1"),
      {:late_grant, "alice", :authority, "k1", &{{:grant, child.(&1)}, nil}},
      {:post, "bob", :command, "k1", &{{:post, ["x"]}, child.(&1).id}}
    ]

    ctx = play(TThread, steps, :plain)
    assert verdicts(ctx, @none).late_grant == :honored
    assert verdicts(ctx, @none).post == :revoked_capability
  end

  test "20 a Space thread title cannot be sealed: the set element is the whole map" do
    twice = fn label ->
      root_cmd(label, "k1", fn _ -> {:create_thread, ["replica:t1", "Title"]} end)
    end

    steps = [genesis("k1"), twice.(:first), twice.(:second)]
    plain = play(Treehouse.Space, steps, :plain)
    sealed = play(Treehouse.Space, steps, :titles)
    entry = %{"replica" => "replica:t1", "title" => "Title"}

    assert state(plain, @none).threads == [entry]
    # Verdicts agree and every replica agrees, but reduction no longer matches plaintext.
    assert verdicts(sealed, @none) == verdicts(plain, @none)
    assert length(state(sealed, @none).threads) == 2
    assert shown(sealed, @all).threads == [entry, entry]
  end

  test "21 a sealed Space name breaks a creation retry unless the ciphertext is reused" do
    root = Lattice.Identity.from_seed("root", "encryption-claim:retry")
    seal = fn -> Base.encode64(Seal.seal("Tree", "k1")) end
    prepare = &Treehouse.Space.prepare_creation(root, "replica:retry", &1, &2)

    first = seal.()
    {:ok, %{replica: replica, pending: pending}} = prepare.(first, nil)
    retained = Enum.reduce(pending, Log.new(replica), &Log.append!(&2, &1))

    assert {:ok, %{status: :ready, pending: []}} = prepare.(first, retained)
    assert {:error, :different_initialization} = prepare.(seal.(), retained)
  end
end
