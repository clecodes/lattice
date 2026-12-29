defmodule Treehouse.ReadmissionVectors do
  @moduledoc """
  Test-only corpus for admitting a removed member again (row readmit).

  One Space and one Thread run on the real `Lattice.Sim`: admit, grant, post, a post
  concurrent with the revoke, `remove_member`, a second invitation and admit, and a
  second grant whose `expires_epoch` is derived from that invitation id. The TS
  enrollment module must reach the same verdicts and author the same admit and grant
  ids from the frames that come before them. The seeds are public synthetic strings.
  """

  alias Lattice.{Authority, Identity, Log, Sim}
  alias Lattice.Carrier.Wire
  alias Treehouse.{EnrollmentVectors, Invitation, ReadModel, Space, Thread}

  @seed "readmit-member"
  @realms ["founder", "member"]
  @member_ops [:post, :author_edit, :author_tombstone]
  @max_epoch 9_007_199_254_740_991
  # Pinned as in `Treehouse.EnrollmentVectors`, so a later Space command leaves these bytes alone.
  @space_ceiling [
    :create_space,
    :create_thread,
    :issue_invitation,
    :revoke_invitation,
    :admit_member,
    :remove_member,
    :catalog_bootstrap_v1,
    :attest_member_key_v1
  ]

  @doc "The grant epoch of a readmission under the invitation `id`."
  @spec expires_epoch(String.t()) :: non_neg_integer()
  def expires_epoch(id) do
    <<n::unsigned-big-48, _::binary>> = :crypto.hash(:sha256, id)
    @max_epoch - n
  end

  @doc "The exact bytes of the exported corpus file."
  @spec encode() :: binary()
  def encode, do: Jason.encode!(ordered(build()), pretty: true) <> "\n"

  @doc "Write the corpus as `<out>/treehouse_readmission/readmission.json`."
  @spec write(String.t()) :: :ok
  def write(out) do
    dir = Path.join(out, "treehouse_readmission")
    File.mkdir_p!(dir)
    File.write!(Path.join(dir, "readmission.json"), encode())
  end

  @doc "Build the scenario."
  @spec build() :: map()
  def build do
    thread_replica = Authority.bind_replica("treehouse:readmit:thread", identity("founder").pub)

    space = Sim.new(Space, "treehouse:readmit:space", @realms, seed: @seed)
    {space, _} = Sim.create_replica(space, "founder", ops: @space_ceiling)
    thread = Sim.new(Thread, "treehouse:readmit:thread", @realms, seed: @seed)
    {thread, _} = Sim.create_replica(thread, "founder")

    {space, _} = Sim.command(space, "founder", :create_space, ["Canopy"])
    {space, _} = Sim.command(space, "founder", :create_thread, [thread_replica, "General"])
    {thread, _} = Sim.command(thread, "founder", :create_thread, ["General"])

    {space, invite1} = invite(space, thread_replica)
    {space, admit1} = admit(space, invite1)
    {thread, grant1} = grant(thread, [])
    thread = Sim.sync_all(thread)
    {thread, p1} = post(thread, "before removal", grant1)
    thread = Sim.sync_all(thread)

    # p2 and the revoke do not see each other.
    {thread, p2} = post(thread, "concurrent with the revoke", grant1)
    {thread, revoke} = Sim.revoke(thread, "founder", grant1.id)
    thread = Sim.sync_all(thread)

    {space, removal} = Sim.command(space, "founder", :remove_member, [pub64("member")])
    {space, invite2} = invite(space, thread_replica)
    {space, admit2} = admit(space, invite2)
    {thread, grant2} = grant(thread, expires_epoch: expires_epoch(invite2.id))
    thread = Sim.sync_all(thread)
    {thread, p3} = post(thread, "after readmission", grant2)
    thread = Sim.sync_all(thread)
    {thread, p4} = post(thread, "under the old grant", grant1)

    space = Sim.sync_all(space)
    thread = Sim.sync_all(thread)

    steps =
      %{
        invite1: invite1,
        admit1: admit1,
        grant1: grant_op(thread, grant1),
        p1: p1,
        p2: p2,
        revoke: revoke,
        removal: removal,
        invite2: invite2,
        admit2: admit2,
        grant2: grant_op(thread, grant2),
        p3: p3,
        p4: p4
      }

    %{
      seeds: Map.new(@realms, &{&1, "#{@seed}:#{&1}"}),
      pubkeys: Map.new(@realms, &{&1, pub64(&1)}),
      expiresEpoch: expires_epoch(invite2.id),
      delegationIds: %{grant1: grant1.id, grant2: grant2.id},
      logs: [
        log_entry("space", "Treehouse.Space", Space, Sim.log(space, "founder")),
        log_entry("thread", "Treehouse.Thread", Thread, Sim.log(thread, "founder"))
      ],
      steps: Map.new(steps, fn {label, op} -> {label, %{id: op.id, deps: op.deps}} end)
    }
  end

  defp invite(space, thread_replica),
    do: Sim.command(space, "founder", :issue_invitation, [pub64("member"), [thread_replica]])

  defp admit(space, invitation) do
    acceptance = Invitation.accept(identity("member"), Sim.replica(space), invitation)

    Sim.command(space, "founder", :admit_member, [
      invitation.id,
      pub64("member"),
      "member",
      acceptance
    ])
  end

  defp grant(thread, opts),
    do: Sim.grant(thread, "founder", "member", [ops: @member_ops] ++ opts)

  defp post(thread, text, delegation),
    do: Sim.command(thread, "member", :post, [text], cap: delegation.id)

  defp grant_op(thread, %{id: id}) do
    thread
    |> Sim.log("founder")
    |> Log.topo_ops()
    |> Enum.find(&match?(%{body: {:grant, %{id: ^id}}}, &1))
  end

  defp log_entry(label, product, module, log) do
    ops = Log.topo_ops(log)
    analysis = Authority.analyze(module, log)
    view = EnrollmentVectors.json(ReadModel.observe(module, log))

    %{
      label: label,
      product: product,
      replica: log.replica,
      frames: Enum.map(ops, &Wire.encode_op/1),
      reasons: EnrollmentVectors.json(analysis.reasons),
      members: view["state"]["members"] || []
    }
  end

  defp identity(realm), do: Identity.from_seed(realm, "#{@seed}:#{realm}")
  defp pub64(realm), do: realm |> identity() |> Map.fetch!(:pub) |> Base.encode64()

  defp ordered(value) when is_map(value) do
    value
    |> Enum.map(fn {key, item} -> {to_string(key), ordered(item)} end)
    |> Enum.sort_by(&elem(&1, 0))
    |> Jason.OrderedObject.new()
  end

  defp ordered(value) when is_list(value), do: Enum.map(value, &ordered/1)
  defp ordered(value), do: value
end
