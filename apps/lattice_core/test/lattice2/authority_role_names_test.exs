defmodule Lattice2.AuthorityRoleNamesTest do
  @moduledoc """
  What a transfer or succession does when its role names something other than a declared role.

  The TypeScript judge is held to the same table by the `*_role_names` vectors.
  """
  use ExUnit.Case, async: true

  alias Lattice.{Authority, Log, Op, Sim}
  alias Lattice.Authority.Delegation

  @names [
    last_writer: :name,
    role_gated: :admin_actions,
    or_set: :members,
    causal_list: :invitations,
    not_in_schema: :ghost
  ]
  @role :admin

  # {form, reason on a legacy replica, reason in the bounded continuation family}
  @undeclared [
    {:transfer_by_member, nil, nil},
    {:transfer_by_holder, nil, nil},
    {:succeed_tick, nil, :continuation_required},
    {:succeed_witnessed, nil, :continuation_required},
    {:succeed_malformed, nil, :continuation_required},
    {:succeed_continuation, :unauthorized_continuation, :malformed_term}
  ]

  @declared [
    {:transfer_by_member, :invalid_transfer, :invalid_transfer},
    {:transfer_by_holder, nil, nil},
    {:succeed_tick, nil, :continuation_required},
    {:succeed_witnessed, :witnessed_recovery_not_configured, :continuation_required},
    {:succeed_malformed, :invalid_succession, :continuation_required},
    {:succeed_continuation, :unauthorized_continuation, :malformed_term}
  ]

  for family <- [:legacy, :bounded], {label, name} <- @names do
    test "#{family}: a role op naming a #{label} field moves no state and no holder" do
      world = world(unquote(family))

      for {form, legacy, bounded} <- @undeclared do
        {log, op} = append(world, form, unquote(name))
        analysis = Authority.analyze(Treehouse.Space, log)
        reason = if unquote(family) == :legacy, do: legacy, else: bounded

        assert {form, analysis.reasons[op.id]} == {form, reason}
        assert Lattice.state(Treehouse.Space, log) == Lattice.state(Treehouse.Space, world.log)
        assert analysis.holders == Authority.analyze(Treehouse.Space, world.log).holders
      end
    end
  end

  for family <- [:legacy, :bounded] do
    test "#{family}: a declared role is judged by its own rules and writes no field" do
      world = world(unquote(family))

      for {form, legacy, bounded} <- @declared do
        {log, op} = append(world, form, @role)
        analysis = Authority.analyze(Treehouse.Space, log)
        reason = if unquote(family) == :legacy, do: legacy, else: bounded

        assert {form, analysis.reasons[op.id]} == {form, reason}
        assert Lattice.state(Treehouse.Space, log) == Lattice.state(Treehouse.Space, world.log)

        {_kind, _role, %Delegation{audience: audience}, _proof} = op.body
        expected = if reason == nil, do: audience, else: Sim.identity(world.sim, "root").pub
        assert {form, analysis.holders[@role]} == {form, expected}
      end
    end
  end

  # Every name has a succession policy that a tick claim satisfies, so only the name can refuse it.
  defp world(family) do
    nonce = Base.url_encode64(:crypto.hash(:sha256, "role-names"), padding: false)

    replica =
      if family == :legacy,
        do: "treehouse:space:role-names",
        else: "replica:treehouse:space:#{nonce}#authority:bounded-continuation-v1"

    sim = Sim.new(Treehouse.Space, replica, ["root", "member", "outsider"], seed: "role-names")
    policy = %{successor: "outsider", dormant_ticks: 0}
    policies = Map.new([@role | Keyword.values(@names)], &{&1, policy})
    {sim, genesis} = Sim.create_replica(sim, "root", policies: policies)
    {:genesis, root_cap, _policies} = genesis.body
    {sim, _} = Sim.command(sim, "root", :create_space, ["Grove"])
    {sim, member_cap} = Sim.grant(sim, "root", "member", ops: [:create_thread])
    sim = Sim.sync_all(sim)
    %{sim: sim, log: Sim.log(sim, "root"), root_cap: root_cap, member_cap: member_cap}
  end

  defp append(world, form, name) do
    roles = if name == @role, do: [@role], else: []
    {realm, body} = role_op(world, form, name, roles)
    identity = Sim.identity(world.sim, realm)
    op = Op.new(identity, world.log.replica, Log.frontier(world.log), :authority, body)
    {Log.append!(world.log, op), op}
  end

  defp role_op(world, :transfer_by_member, name, _roles),
    do: {"member", {:transfer, name, handed_on(world, "member", world.member_cap, []), 0}}

  defp role_op(world, :transfer_by_holder, name, roles),
    do: {"root", {:transfer, name, handed_on(world, "root", world.root_cap, roles), 0}}

  defp role_op(world, form, name, roles) do
    outsider = Sim.identity(world.sim, "outsider")
    claim = Delegation.new(outsider, world.log.replica, outsider.pub, ops: [], roles: roles)

    proof =
      case form do
        :succeed_tick -> 3
        :succeed_witnessed -> {:witnessed, %{}}
        :succeed_malformed -> "3"
        :succeed_continuation -> {:continuation_v1, %{}}
      end

    {"outsider", {:succeed, name, claim, proof}}
  end

  defp handed_on(world, from, parent, roles) do
    Delegation.new(
      Sim.identity(world.sim, from),
      world.log.replica,
      Sim.identity(world.sim, "outsider").pub,
      ops: [:create_thread],
      roles: roles,
      parent_id: parent.id
    )
  end
end
