# Demo relay entrypoint with demo admission (row 621). Demo scaffolding only.
#
# Usage:
#   elixir -pa <ebin dirs> scripts/demo_relay_node.exs <manifest.json> \
#     --admit-instances <name,name> --admit-port <port>
#   mix run --no-start scripts/demo_relay_node.exs <manifest.json> \
#     --admit-instances <name,name> --admit-port <port>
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

usage = fn ->
  IO.puts(
    :stderr,
    "usage: demo_relay_node.exs <manifest.json> --admit-instances <name,name> " <>
      "--admit-port <0..65535> (demo scaffolding; loopback admit endpoint)"
  )

  System.halt(64)
end

{opts, rest, invalid} =
  OptionParser.parse(System.argv(), strict: [admit_instances: :string, admit_port: :integer])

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

# Intern the product schemas' command and role atoms before `Log.restore/1` (`[:safe]`)
# and wire decoding run in this fresh VM, as `demo_ecosystem_relay.sh` does.
Enum.each(
  [Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool],
  &Code.ensure_loaded!/1
)

Application.put_env(:lattice_carrier_server, :demo_admission, instances: instances, port: port)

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

System.argv([manifest])
Code.require_file(Path.expand("../apps/lattice_carrier_server/priv/pilot_node.exs", __DIR__))
