# Demo relay entrypoint with demo admission (row 621). Demo scaffolding only.
#
# Usage:
#   elixir -pa <ebin dirs> scripts/demo_relay_node.exs <manifest.json> \
#     --admit-instances <name,name> --admit-port <port>
#   mix run --no-start scripts/demo_relay_node.exs <manifest.json> \
#     --admit-instances <name,name> --admit-port <port> \
#     [--slots-dir <path> [--slot-base-port <0 or 1..65519>] [--slot-public-origin <https origin>]]
#     [--source-header <name>]
#
# --source-header (row 703) is for a relay behind a local reverse proxy that sets that request
# header to the visitor's address on every proxied request: the per-source limits then key on
# it, but only when the direct peer is loopback (`LatticeCarrierServer.Source`). Without it
# they key on the socket peer, so every visitor behind a proxy shares one source.
#
# This is the only path that enables `LatticeCarrierServer.DemoAdmission`. It sets the
# application env and then runs the unchanged `pilot_node.exs` against the manifest. The
# admit endpoint listens on 127.0.0.1 only; anyone who can reach it can admit a key. The
# relay operator can read every stored operation and can withhold any of them, and an
# admitted key gains no semantic authority. The pilot release refuses to boot with this
# set, and nothing in the release reads it.
#
# Prints `DEMO_ADMIT_READY <port>` once the admit listener is bound, alongside the
# `INSTANCE` and `PILOT_READY` lines `pilot_node.exs` prints; the order is not fixed.
#
# --slots-dir (row 623, demo scaffolding) also enables `LatticeCarrierServer.DemoSlots`: a
# labelled pool of up to 16 demo slots, claimed through `POST /demo/slots/claim` on the same
# loopback listener by a demo-admitted key holding a bounded Treehouse Space or Thread
# genesis. Each claimed slot is its own loopback carrier instance (port base + slot number,
# or an ephemeral port when the base is 0; --slot-public-origin needs a non-zero base).
# Slot claims and logs live under the directory and survive restarts. The relay operator
# can read every stored operation in every slot and can withhold any of them; every
# admitted key (anyone can admit one) can read every slot. Once the slot owner runs it
# prints `DEMO_SLOT_LIMITS ...` (row 642: the effective per-slot ceiling and cutoff and the
# slot pool's volume bound), then `DEMO_SLOTS_READY <claimed>/<total>`. `--slot-*` without
# `--slots-dir` is a usage error.

usage = fn ->
  IO.puts(
    :stderr,
    "usage: demo_relay_node.exs <manifest.json> --admit-instances <name,name> " <>
      "--admit-port <0..65535> [--slots-dir <path> [--slot-base-port <0 or 1..65519>] " <>
      "[--slot-public-origin <https origin>, needs a non-zero slot base port]] " <>
      "[--source-header <name set by a local proxy>] " <>
      "(demo scaffolding; loopback admit endpoint)"
  )

  System.halt(64)
end

{opts, rest, invalid} =
  OptionParser.parse(System.argv(),
    strict: [
      admit_instances: :string,
      admit_port: :integer,
      slots_dir: :string,
      slot_base_port: :integer,
      slot_public_origin: :string,
      source_header: :string
    ]
  )

{manifest, instances, port} =
  with [] <- invalid,
       [manifest] <- rest,
       {:ok, raw_instances} <- Keyword.fetch(opts, :admit_instances),
       {:ok, port} when port in 0..65_535 <- Keyword.fetch(opts, :admit_port),
       instances = raw_instances |> String.split(",", trim: true) |> Enum.map(&String.trim/1),
       true <- instances != [] and Enum.all?(instances, &(&1 != "")) do
    {manifest, instances, port}
  else
    _invalid -> usage.()
  end

slots =
  case Keyword.fetch(opts, :slots_dir) do
    {:ok, dir} when dir != "" ->
      base_port = Keyword.get(opts, :slot_base_port, 0)
      origin = Keyword.get(opts, :slot_public_origin)

      config =
        [dir: Path.expand(dir), base_port: base_port] ++
          if(origin, do: [public_origin: origin], else: [])

      # The same check the slot owner applies at boot, so a bad flag is a usage error.
      if LatticeCarrierServer.DemoSlots.parse_config(config) == :error, do: usage.()

      config

    {:ok, _empty} ->
      usage.()

    :error ->
      if Keyword.has_key?(opts, :slot_base_port) or Keyword.has_key?(opts, :slot_public_origin),
        do: usage.(),
        else: nil
  end

source_header =
  case Keyword.fetch(opts, :source_header) do
    {:ok, ""} -> usage.()
    {:ok, name} -> name
    :error -> nil
  end

# Intern the product schemas' command and role atoms before `Log.restore/1` (`[:safe]`)
# and wire decoding run in this fresh VM, as `demo_ecosystem_relay.sh` does.
Enum.each(
  [Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool],
  &Code.ensure_loaded!/1
)

Application.put_env(:lattice_carrier_server, :demo_admission, instances: instances, port: port)

if slots, do: Application.put_env(:lattice_carrier_server, :demo_slots, slots)

if source_header,
  do: Application.put_env(:lattice_carrier_server, :source_header, source_header)

# pilot_node.exs blocks after PILOT_READY, so the admit port is reported from here.
spawn(fn ->
  Enum.reduce_while(1..1_200, nil, fn _attempt, nil ->
    case LatticeCarrierServer.DemoAdmission.port() do
      bound when is_integer(bound) ->
        IO.puts("DEMO_ADMIT_READY #{bound}")
        {:halt, bound}

      nil ->
        Process.sleep(50)
        {:cont, nil}
    end
  end)
end)

if slots do
  spawn(fn ->
    Enum.reduce_while(1..1_200, nil, fn _attempt, nil ->
      # Row 642: the effective per-slot limits need the admission table too.
      with {claimed, total} <- LatticeCarrierServer.DemoSlots.status(),
           %{} = limits <- LatticeCarrierServer.DemoAdmission.limits_for({:demo_slot, 1}) do
        pool = LatticeCarrierServer.DemoSlots.pool_bound_bytes(Map.put(limits, :slots, total))

        IO.puts(
          "DEMO_SLOT_LIMITS ceiling=#{limits.ceiling_bytes}B/#{limits.ceiling_ops} " <>
            "cutoff=#{limits.admitted_cutoff_bytes}B/#{limits.admitted_cutoff_ops} " <>
            "pool_at_rest=#{pool.at_rest}B pool_peak=#{pool.peak}B"
        )

        IO.puts("DEMO_SLOTS_READY #{claimed}/#{total}")
        {:halt, :ok}
      else
        nil ->
          Process.sleep(50)
          {:cont, nil}
      end
    end)
  end)
end

System.argv([manifest])
Code.require_file(Path.expand("../apps/lattice_carrier_server/priv/pilot_node.exs", __DIR__))
