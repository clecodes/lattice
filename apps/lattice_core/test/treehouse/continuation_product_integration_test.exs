defmodule Treehouse.ContinuationProductIntegrationTest do
  use ExUnit.Case, async: false

  alias Lattice.{Authority, Log, Op, Sim}
  alias Lattice.Authority.{ContinuationCertificate, Delegation}
  alias Lattice.Carrier.Wire
  alias Treehouse.{ContinuationFixtures, Space}

  test "continued Space admin commands retain all effects and refusals across runtimes" do
    nonce = ContinuationFixtures.digest("product-continuation-integration")
    replica = "replica:treehouse:space:#{nonce}#authority:bounded-continuation-v1"
    realms = ["founder", "holder", "nominee", "heir", "w1", "w2", "w3"]

    {sim, _genesis} =
      Sim.new(Space, replica, realms, seed: "r04-r10") |> Sim.create_replica("founder")

    {sim, _name} = Sim.command(sim, "founder", :create_space, ["Canopy"])
    root = Sim.identity(sim, "founder")
    witnesses = Enum.map(["w1", "w2", "w3"], &Sim.identity(sim, &1).pub) |> Enum.sort()

    profile = %{
      mode: :bounded_continuation,
      version: 1,
      product: :treehouse,
      kind: :space,
      role: :admin,
      nominee: Sim.identity(sim, "nominee").pub,
      witnesses: witnesses,
      threshold: 2,
      max_lease_epochs: 7
    }

    beacon = %{
      mode: :witnessed,
      version: 1,
      witnesses: witnesses,
      threshold: 2,
      max_epoch_step: 1
    }

    pin_delegation = Delegation.genesis(root, sim.replica, ops: [], roles: [], live: false)

    {sim, _pin} =
      Sim.append(
        sim,
        "founder",
        :authority,
        {:genesis, pin_delegation, %{__continuation__: profile, __beacon__: beacon}}
      )

    {sim, _epoch0} = Sim.beacon(sim, "founder", 0)

    {sim, old_cap} =
      Sim.transfer(sim, "founder", "holder", :admin, ops: [:create_thread], expires_epoch: 6)

    sim = Sim.sync_all(sim)

    {sim, first} =
      Sim.command(sim, "holder", :create_thread, ["thread:first", "First"], cap: old_cap.id)

    assert false == Sim.quarantined(sim, "holder", first.id)
    sim = Sim.sync_all(sim)

    # No founder signing state is available to renewal, witness ticks or new commands.
    sim = %{
      sim
      | realms: Map.delete(sim.realms, "founder"),
        logs: Map.delete(sim.logs, "founder"),
        caps: Map.delete(sim.caps, "founder")
    }

    {sim, _epoch1} = Sim.beacon(sim, "w1", 1, witnesses: ["w1", "w2"])
    sim = Sim.sync_all(sim)

    # Row 757 checkpoints: what BEAM rules on a command citing a grant, beside what the
    # TypeScript judge and grant lookup say at the same frontier. A branch never joins `sim`.
    continuation =
      Delegation.new(
        Sim.identity(sim, "nominee"),
        sim.replica,
        Sim.identity(sim, "nominee").pub,
        ops: [:create_thread],
        roles: [:admin],
        live: false,
        expires_epoch: 7
      )

    refused_sim = refused_continuation(sim, continuation)
    refused = checkpoint(refused_sim, "nominee", continuation.id)
    assert refused.verdict == :invalid_capability
    refused = Map.merge(refused, %{label: "refused", lookup: nil, state: "absent"})

    # A grant under the refused one: its own frame is honored, so only the grant lookup's
    # requirement of an honored succession keeps the child from being offered.
    refused_grant =
      Delegation.new(
        Sim.identity(sim, "nominee"),
        sim.replica,
        Sim.identity(sim, "heir").pub,
        parent_id: continuation.id,
        ops: [:create_thread],
        roles: [:admin],
        live: false,
        expires_epoch: 7
      )

    {refused_sim, introduced} =
      Sim.append(refused_sim, "nominee", :authority, {:grant, refused_grant})

    assert false == Sim.quarantined(refused_sim, "nominee", introduced.id)
    orphan = checkpoint(Sim.sync_all(refused_sim), "heir", refused_grant.id)
    assert orphan.verdict == :invalid_capability
    orphan = Map.merge(orphan, %{label: "refused_child", lookup: nil, state: "absent"})

    {sim, acquired} =
      Sim.continue_role(sim, "nominee", :admin,
        ops: [:create_thread],
        expires_epoch: 7,
        witnesses: ["w1", "w2"]
      )

    assert false == Sim.quarantined(sim, "nominee", acquired.id)
    {:succeed, :admin, new_cap, _certificate} = acquired.body
    assert new_cap.id == continuation.id
    sim = Sim.sync_all(sim)

    honored = checkpoint(sim, "nominee", new_cap.id)
    assert honored.verdict == nil
    honored = Map.merge(honored, %{label: "honored", lookup: new_cap.id, state: "usable"})

    {revoked_sim, _revoke} = Sim.revoke(sim, "nominee", new_cap.id)
    revoked = checkpoint(Sim.sync_all(revoked_sim), "nominee", new_cap.id)
    assert revoked.verdict == :revoked_capability

    revoked =
      Map.merge(revoked, %{label: "revoked", lookup: nil, state: "revoked_capability"})

    # The lease is inherited, as `authorTreehouseRoleTransfer` does: a child may not outlive it.
    {transfer_sim, child} =
      Sim.transfer(sim, "nominee", "heir", :admin, ops: [:create_thread], expires_epoch: 7)

    assert child.parent_id == new_cap.id
    transfer_sim = Sim.sync_all(transfer_sim)
    transferred = checkpoint(transfer_sim, "heir", child.id)
    assert transferred.verdict == nil

    transferred =
      Map.merge(transferred, %{label: "transferred", lookup: child.id, state: "usable"})

    # The nominee's own grant stays unrevoked and unexpired after it hands admin on, but BEAM
    # no longer honors a role-gated command citing it, so the lookup must not offer it.
    displaced = checkpoint(transfer_sim, "nominee", new_cap.id)
    assert displaced.verdict == :not_holder
    displaced = Map.merge(displaced, %{label: "displaced", lookup: nil, state: "usable"})

    # A new signed wrapper cannot reuse consent for the preceding acquisition
    # and frontier. Keep the authentic refused operation in the product history.
    {sim, replayed_consent} = Sim.append(sim, "nominee", :authority, acquired.body)

    assert {true, :invalid_continuation_certificate} ==
             Sim.quarantined(sim, "nominee", replayed_consent.id)

    sim = Sim.sync_all(sim)
    assert Authority.holder_epoch(Space, Sim.log(sim, "nominee"), :admin).op_id == acquired.id

    {sim, stale} =
      Sim.command(sim, "holder", :create_thread, ["thread:stale", "Must not appear"],
        cap: old_cap.id
      )

    assert {true, :not_holder} == Sim.quarantined(sim, "holder", stale.id)
    sim = Sim.sync_all(sim)

    {sim, second} =
      Sim.command(sim, "nominee", :create_thread, ["thread:second", "Second"], cap: new_cap.id)

    assert false == Sim.quarantined(sim, "nominee", second.id)
    sim = Sim.sync_all(sim)

    sim =
      Enum.reduce(2..8, sim, fn epoch, current ->
        {next, _beacon} = Sim.beacon(current, "w1", epoch, witnesses: ["w1", "w2"])
        Sim.sync_all(next)
      end)

    lapsed = checkpoint(sim, "nominee", new_cap.id)
    assert lapsed.verdict == :lease_expired
    lapsed = Map.merge(lapsed, %{label: "lapsed", lookup: nil, state: "lease_expired"})

    {sim, expired} =
      Sim.command(sim, "nominee", :create_thread, ["thread:expired", "Must not appear either"],
        cap: new_cap.id
      )

    assert {true, :lease_expired} == Sim.quarantined(sim, "nominee", expired.id)
    sim = Sim.sync_all(sim)
    log = Sim.log(sim, "nominee")
    state = Lattice.state(Space, log)
    assert state.name == "Canopy"

    assert state.threads == [
             %{"replica" => "thread:first", "title" => "First"},
             %{"replica" => "thread:second", "title" => "Second"}
           ]

    assert state.admin_actions == "create_thread"
    assert Authority.holder_epoch(Space, log, :admin).op_id == acquired.id
    assert Enum.all?(Log.topo_ops(log), &Op.valid?/1)

    path =
      Path.join(
        System.tmp_dir!(),
        "treehouse-product-continuation-#{System.unique_integer([:positive])}.json"
      )

    on_exit(fn -> File.rm(path) end)

    File.write!(
      path,
      Jason.encode!(%{
        frames: Enum.map(Log.topo_ops(log), &Wire.encode_op/1),
        name: state.name,
        threads: state.threads,
        adminAction: state.admin_actions,
        holder: Base.encode64(Sim.identity(sim, "nominee").pub),
        acquisition: acquired.id,
        checkpoints: [refused, orphan, honored, revoked, transferred, displaced, lapsed],
        reasons: %{
          replayed_consent.id => "invalid_continuation_certificate",
          stale.id => "not_holder",
          expired.id => "lease_expired"
        }
      })
    )

    client = Path.expand("../../../../clients/lattice-client", __DIR__)

    {output, status} =
      System.cmd(
        Path.join(client, "node_modules/.bin/tsx"),
        ["test/support/assert_treehouse_continuation.ts", path],
        cd: client,
        stderr_to_stdout: true
      )

    assert status == 0, output
    assert output =~ "TREEHOUSE_CONTINUATION_PRODUCT_OK"
  end

  defp checkpoint(sim, realm, capability) do
    {probed, probe} =
      Sim.command(sim, realm, :create_thread, ["thread:probe", "Probe"], cap: capability)

    verdict =
      case Sim.quarantined(probed, realm, probe.id) do
        false -> nil
        {true, reason} -> reason
      end

    %{
      frames: Enum.map(Log.topo_ops(Sim.log(sim, realm)), &Wire.encode_op/1),
      probe: Wire.encode_op(probe),
      audience: Base.encode64(Sim.identity(sim, realm).pub),
      capability: capability,
      verdict: verdict
    }
  end

  # One witness is below the threshold of two, so the judges refuse the acquisition and its grant.
  defp refused_continuation(sim, delegation) do
    {:ok, review} =
      Authority.continuation_review(
        Space,
        Sim.log(sim, "nominee"),
        :admin,
        Sim.identity(sim, "nominee").pub,
        Log.frontier(Sim.log(sim, "nominee")),
        delegation
      )

    certificate = ContinuationCertificate.new(review.claim, [Sim.identity(sim, "w1")])

    {sim, refused} =
      Sim.append(
        sim,
        "nominee",
        :authority,
        {:succeed, :admin, delegation, {:continuation_v1, certificate}}
      )

    assert {true, :invalid_continuation_certificate} ==
             Sim.quarantined(sim, "nominee", refused.id)

    Sim.sync_all(sim)
  end
end
