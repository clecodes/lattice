# Local smoke check for demo admission (row 621). Demo scaffolding only.
#
# Usage (with `scripts/demo_ecosystem_relay.sh --demo-admission` running):
#   mix run --no-compile --no-start scripts/demo_admit_smoke.exs \
#     [--dir output/demo_ecosystem] [--admit-port 4210] [--no-post]
#
# Generates a fresh disposable Ed25519 key, admits it through the loopback admit
# endpoint, then reads the Treehouse Space and Thread routes under the derived realm.
# Unless --no-post, it relays one Thread `post` without a capability and prints the
# verdict judged over the pulled log: the relay stores the op, and readers quarantine it
# (`no_capability`). That writes one junk op into the local Thread log;
# `scripts/demo_ecosystem_relay.sh --reset` clears it. It refuses any endpoint that is
# not loopback, so it never targets a hosted relay.

alias Lattice.{Authority, Identity, Log, Op, Sync}
alias Lattice.Carrier.WebSocket

Enum.each(
  [Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool],
  &Code.ensure_loaded!/1
)

fail = fn message ->
  IO.puts(:stderr, "DEMO_ADMIT_SMOKE_FAILED #{message}")
  System.halt(1)
end

{opts, rest, invalid} =
  OptionParser.parse(System.argv(), strict: [dir: :string, admit_port: :integer, post: :boolean])

if rest != [] or invalid != [] do
  IO.puts(:stderr, "usage: demo_admit_smoke.exs [--dir <path>] [--admit-port <port>] [--no-post]")
  System.halt(64)
end

dir = Keyword.get(opts, :dir, System.get_env("DEMO_ECOSYSTEM_DIR") || "output/demo_ecosystem")
admit_port = Keyword.get(opts, :admit_port, 4210)
post? = Keyword.get(opts, :post, true)

summary =
  case File.read(Path.join(dir, "demo-endpoints.json")) do
    {:ok, json} -> Jason.decode!(json)
    {:error, reason} -> fail.("cannot read #{dir}/demo-endpoints.json: #{inspect(reason)}")
  end

loopback? = fn host -> host in ["127.0.0.1", "localhost", "::1", "[::1]"] end

endpoint = fn name ->
  ep = Enum.find(summary["endpoints"], &(&1["name"] == name)) || fail.("no #{name} endpoint")
  uri = URI.parse(ep["ws_url"])

  unless uri.scheme == "ws" and loopback?.(uri.host) and is_integer(uri.port) do
    fail.("#{name} ws_url is not a loopback ws:// URL; this smoke never targets a hosted relay")
  end

  %{
    host: uri.host,
    port: uri.port,
    path: uri.path || "/carrier",
    replica: ep["replica"],
    peer_realm: ep["peer_realm"],
    peer_pubkey: Base.decode64!(ep["peer_pubkey"])
  }
end

space = endpoint.("treehouse_space")
thread = endpoint.("treehouse_thread")

{pub, priv} = :crypto.generate_key(:eddsa, :ed25519)
{:ok, _apps} = Application.ensure_all_started(:inets)

admitted =
  case :httpc.request(
         :post,
         {~c"http://127.0.0.1:#{admit_port}/demo/admit", [], ~c"application/json",
          Jason.encode!(%{pubkey: Base.encode64(pub)})},
         [timeout: 5_000],
         body_format: :binary
       ) do
    {:ok, {{_http, 200, _reason}, _headers, body}} -> Jason.decode!(body)
    other -> fail.("admit refused: #{inspect(other)}")
  end

realm = admitted["realm"]
identity = %Identity{realm_id: realm, pub: pub, priv: priv}
IO.puts("ADMITTED #{realm} expires_in_s=#{admitted["expires_in_s"]}")

connect = fn ep ->
  case WebSocket.connect(
         hostname: ep.host,
         port: ep.port,
         path: ep.path,
         identity: identity,
         realm: realm,
         peer_realm: ep.peer_realm,
         peer_pubkey: ep.peer_pubkey,
         replica: ep.replica
       ) do
    {:ok, conn} -> conn
    {:error, reason} -> fail.("connect refused: #{inspect(reason)}")
  end
end

pull_log = fn ep ->
  conn = connect.(ep)
  {:ok, ops, conn} = WebSocket.pull(conn, MapSet.new())
  :ok = WebSocket.close(conn)
  {log, _report} = Sync.deliver(Log.new(ep.replica), ops)
  log
end

for {label, ep} <- [{"SPACE", space}, {"THREAD", thread}] do
  conn = connect.(ep)
  {:ok, ids, conn} = WebSocket.advertise(conn, nil)
  :ok = WebSocket.close(conn)
  IO.puts("#{label} frontier #{length(Enum.to_list(ids))} ops")
end

if post? do
  log = pull_log.(thread)

  op =
    Op.new(identity, thread.replica, Log.frontier(log), :command, {:post, ["demo admit smoke"]})

  conn = connect.(thread)

  case WebSocket.relay(conn, op) do
    {:ok, %{accepted: [id]}, conn} ->
      :ok = WebSocket.close(conn)
      IO.puts("RELAY accepted #{id}")

    other ->
      fail.("relay not accepted: #{inspect(other)}")
  end

  reasons = Authority.analyze(Treehouse.Thread, pull_log.(thread)).reasons

  case Map.get(reasons, op.id) do
    :no_capability -> IO.puts("VERDICT no_capability (stored, not counted)")
    other -> fail.("expected the no_capability verdict, got #{inspect(other)}")
  end
end
