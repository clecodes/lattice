defmodule Treehouse.ContinuationBeaconPinVectors do
  @moduledoc """
  Deterministic parity vector for the root's combined continuation and beacon pin, and for what
  that pin permits once the key that started the Space is gone.

  The combined pin is `Treehouse.ContinuationFixtures.pin/2` itself, authored over the product's
  bounded Space creation. The second history differs only in its pin, which is the product's
  `__continuation__`-only pin. Every key derives from a public label, so none is a real key.
  """

  alias Lattice.{Authority, Identity, Log, Op, Sim}
  alias Lattice.Carrier.Wire
  alias Treehouse.ContinuationFixtures, as: F
  alias Treehouse.Space

  @label "lattice-continuation-beacon-pin-vector-v1"
  @realms ~w(starter holder nominee w1 w2 w3)
  @path "clients/lattice-client/test/vectors/treehouse/continuation_beacon_pin_v1.json"

  @spec relative_path() :: String.t()
  def relative_path, do: @path

  @doc "The handoff the combined pin permits after the starter is gone, with each op labelled."
  @spec combined() :: {Sim.t(), [{atom(), Op.t()}]}
  def combined do
    {sim, creation} = created()
    {sim, pin, _profile} = F.pin(sim, author: "starter")
    {sim, before_loss} = transfer_then_lose_starter(%{sim | module: Space})

    {sim, beacon} = Sim.beacon(sim, "w1", 1, witnesses: ["w1", "w2"])
    sim = Sim.sync_all(sim)

    {sim, continuation} =
      Sim.continue_role(sim, "nominee", :admin,
        ops: [:create_thread],
        expires_epoch: 7,
        witnesses: ["w1", "w2"]
      )

    {:succeed, :admin, new_cap, _certificate} = continuation.body
    sim = Sim.sync_all(sim)
    {:transfer, :admin, old_cap, _tick} = before_loss[:transfer].body

    {sim, stale} =
      Sim.command(sim, "holder", :create_thread, ["thread:stale", "Stale"], cap: old_cap.id)

    sim = Sim.sync_all(sim)

    {sim, first} =
      Sim.command(sim, "nominee", :create_thread, ["thread:first", "First"], cap: new_cap.id)

    {Sim.sync_all(sim),
     creation ++
       [pin: pin] ++
       before_loss ++
       [
         witnessed_beacon: beacon,
         continuation: continuation,
         stale_holder_command: stale,
         nominee_command: first
       ]}
  end

  @doc "The same loss under a `__continuation__`-only pin, up to the witnessed beacon."
  @spec continuation_only() :: {Sim.t(), [{atom(), Op.t()}]}
  def continuation_only do
    {sim, creation} = created()

    {:ok, pin} =
      Space.prepare_continuation_pin(
        Sim.identity(sim, "starter"),
        Sim.log(sim, "starter"),
        Map.take(F.profile(sim), [:nominee, :witnesses, :threshold, :max_lease_epochs])
      )

    sim = append_everywhere(%{sim | module: Space}, pin)
    {sim, before_loss} = transfer_then_lose_starter(sim)
    {sim, beacon} = Sim.beacon(sim, "w1", 1, witnesses: ["w1", "w2"])

    {Sim.sync_all(sim), creation ++ [pin: pin] ++ before_loss ++ [witnessed_beacon: beacon]}
  end

  @spec vector() :: map()
  def vector do
    {sim, _ops} = combined = combined()

    %{
      format: "lattice-continuation-beacon-pin-vector-v1",
      seeds: Map.new(@realms, &{&1, Base.encode16(seed(&1), case: :lower)}),
      nonce_replica: nonce_replica(),
      name: "Canopy",
      profile: %{threshold: 2, max_lease_epochs: 7},
      replica: sim.replica,
      histories: %{
        combined: history(combined),
        continuation_only: history(continuation_only())
      }
    }
  end

  @spec encoded() :: binary()
  def encoded, do: Jason.encode!(sorted(vector()), pretty: true) <> "\n"

  @spec write!(String.t()) :: :ok
  def write!(path), do: File.write!(path, encoded())

  # `F.pin/2` reads the Space kind from its own fixture module, so creation keeps that module until
  # the pin is signed. The pin's bytes do not depend on it; every later step is judged as `Space`.
  defp created do
    sim = Sim.new(F.Space, nonce_replica(), @realms, seed: @label)
    starter = Sim.identity(sim, "starter")

    {:ok, %{replica: replica, pending: [genesis, creation]}} =
      Space.prepare_bounded_creation(starter, nonce_replica(), "Canopy")

    {:genesis, delegation, _policies} = genesis.body

    sim = %{
      sim
      | replica: replica,
        logs: Map.new(@realms, &{&1, Log.new(replica)}),
        caps: Map.put(sim.caps, "starter", [delegation])
    }

    sim = Enum.reduce([genesis, creation], sim, &append_everywhere(&2, &1))
    {sim, [genesis: genesis, create_space: creation]}
  end

  defp append_everywhere(sim, op),
    do: %{sim | logs: Map.new(sim.logs, fn {realm, log} -> {realm, Log.append!(log, op)} end)}

  # The holder outlives the starter, so its later command can show who holds the role.
  defp transfer_then_lose_starter(sim) do
    {sim, epoch0} = Sim.beacon(sim, "starter", 0)

    {sim, _delegation} =
      Sim.transfer(sim, "starter", "holder", :admin, ops: [:create_thread], expires_epoch: 6)

    [transfer_id] = Log.frontier(Sim.log(sim, "starter"))
    {:ok, transfer} = Log.fetch(Sim.log(sim, "starter"), transfer_id)
    sim = Sim.sync_all(sim)

    sim = %{
      sim
      | realms: Map.delete(sim.realms, "starter"),
        logs: Map.delete(sim.logs, "starter"),
        caps: Map.delete(sim.caps, "starter")
    }

    {sim, [root_beacon: epoch0, transfer: transfer]}
  end

  defp history({sim, ops}) do
    log = Sim.log(sim, "nominee")
    epoch = Authority.holder_epoch(Space, log, :admin)

    %{
      holder: Base.encode64(epoch.holder),
      holder_epoch: epoch.op_id,
      reasons: Authority.analyze(Space, log).reasons,
      ops:
        for {label, op} <- ops do
          %{
            label: label,
            id: op.id,
            canonical_base64: Base.encode64(Op.canonical_encoding(op)),
            frame: Wire.encode_op(op)
          }
        end
    }
  end

  # Atom-keyed map order depends on the VM's atom table, so every object is emitted key-sorted.
  defp sorted(%{} = map) do
    map
    |> Enum.map(fn {key, value} -> {to_string(key), sorted(value)} end)
    |> Enum.sort()
    |> Jason.OrderedObject.new()
  end

  defp sorted(list) when is_list(list), do: Enum.map(list, &sorted/1)
  defp sorted(other), do: other

  defp nonce_replica, do: "replica:treehouse:space:" <> F.digest(@label <> "-space-nonce")

  # The Ed25519 seed `Sim.new/4` derives for this realm through `Identity.from_seed/2`.
  defp seed(realm) do
    seed = :crypto.hash(:sha256, "#{@label}:#{realm}")
    {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    ^pub = Identity.from_seed(realm, "#{@label}:#{realm}").pub
    seed
  end
end
