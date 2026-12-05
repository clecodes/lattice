# Local smoke check for demo admission (row 621). Demo scaffolding only.
#
# Usage (with `scripts/demo_ecosystem_relay.sh --demo-admission` running):
#   mix run --no-compile --no-start scripts/demo_admit_smoke.exs \
#     [--dir output/demo_ecosystem] [--admit-port 4210] [--no-post] \
#     [--admit-url http://127.0.0.1:8080/demo/admit] [--routes-origin http://127.0.0.1:8080]
#
# Generates a fresh disposable Ed25519 key, admits it through the loopback admit
# endpoint, then reads the Treehouse Space and Thread routes under the derived realm.
# Unless --no-post, it relays one Thread `post` without a capability and prints the
# verdict judged over the pulled log: the relay stores the op, and readers quarantine it
# (`no_capability`). That writes one junk op into the local Thread log;
# `scripts/demo_ecosystem_relay.sh --reset` clears it.
#
# --admit-url replaces the default `http://127.0.0.1:<admit-port>/demo/admit`, for example
# to go through the Fly testbed's Caddy proxy. --routes-origin replaces each route with
# `ws://<host>:<port>/ws/<name>`, the Caddy path. Both must be loopback `http://` URLs, so
# the smoke never targets a hosted relay over the network; inside the Fly VM it reaches the
# hosted fixture through its own loopback proxy. A fixture whose Treehouse routes are not
# loopback (the hosted one) needs --routes-origin and is smoked read-only: posting is
# refused unless --no-post is given. Argument errors exit 64 before any network I/O.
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

usage_fail = fn message ->
  IO.puts(:stderr, "DEMO_ADMIT_SMOKE_REFUSED #{message}")
  System.halt(64)
end

{opts, rest, invalid} =
  OptionParser.parse(System.argv(),
    strict: [
      dir: :string,
      admit_port: :integer,
      post: :boolean,
      admit_url: :string,
      routes_origin: :string
    ]
  )

if rest != [] or invalid != [] do
  IO.puts(
    :stderr,
    "usage: demo_admit_smoke.exs [--dir <path>] [--admit-port <port>] [--no-post] " <>
      "[--admit-url <loopback http url>] [--routes-origin <loopback http origin>]"
  )

  System.halt(64)
end

loopback? = fn host -> host in ["127.0.0.1", "localhost", "::1", "[::1]"] end

loopback_http = fn flag, url ->
  uri = URI.parse(url)

  if uri.scheme == "http" and loopback?.(uri.host) and is_integer(uri.port) do
    uri
  else
    usage_fail.("#{flag} must be a loopback http:// URL (got #{inspect(url)})")
  end
end

dir = Keyword.get(opts, :dir, System.get_env("DEMO_ECOSYSTEM_DIR") || "output/demo_ecosystem")
admit_port = Keyword.get(opts, :admit_port, 4210)
post? = Keyword.get(opts, :post, true)

admit_url =
  case Keyword.fetch(opts, :admit_url) do
    {:ok, url} -> url |> then(&loopback_http.("--admit-url", &1)) |> URI.to_string()
    :error -> "http://127.0.0.1:#{admit_port}/demo/admit"
  end

routes_origin =
  case Keyword.fetch(opts, :routes_origin) do
    {:ok, url} -> loopback_http.("--routes-origin", url)
    :error -> nil
  end

summary =
  case File.read(Path.join(dir, "demo-endpoints.json")) do
    {:ok, json} -> Jason.decode!(json)
    {:error, reason} -> fail.("cannot read #{dir}/demo-endpoints.json: #{inspect(reason)}")
  end

treehouse = ["treehouse_space", "treehouse_thread"]

find_endpoint = fn name ->
  Enum.find(summary["endpoints"], &(&1["name"] == name)) || fail.("no #{name} endpoint")
end

hosted? =
  Enum.any?(treehouse, fn name ->
    uri = URI.parse(find_endpoint.(name)["ws_url"] || "")
    not (uri.scheme == "ws" and loopback?.(uri.host) and is_integer(uri.port))
  end)

cond do
  hosted? and routes_origin == nil ->
    usage_fail.(
      "the fixture's Treehouse routes are not loopback; a hosted fixture needs --routes-origin"
    )

  hosted? and post? ->
    usage_fail.("a hosted fixture is smoked read-only; pass --no-post")

  true ->
    :ok
end

endpoint = fn name ->
  ep = find_endpoint.(name)

  {host, port, path} =
    case routes_origin do
      %URI{host: host, port: port} ->
        {host, port, "/ws/#{name}"}

      nil ->
        uri = URI.parse(ep["ws_url"])
        {uri.host, uri.port, uri.path || "/carrier"}
    end

  %{
    host: host,
    port: port,
    path: path,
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
         {String.to_charlist(admit_url), [], ~c"application/json",
          Jason.encode!(%{pubkey: Base.encode64(pub)})},
         # No redirects: a loopback proxy must not bounce the admit POST to another host.
         [timeout: 5_000, autoredirect: false],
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

for {label, ep} <- [{"SPACE", space}, {"THREAD", thread}] do
  IO.puts("#{label} pulled #{MapSet.size(Log.op_ids(pull_log.(ep)))} ops")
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
