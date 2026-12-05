# Local smoke check for the demo slot pool (row 623). Demo scaffolding only.
#
# Usage (with `scripts/demo_ecosystem_relay.sh --demo-admission --demo-slots` running):
#   mix run --no-compile --no-start scripts/demo_slot_smoke.exs \
#     [--dir output/demo_ecosystem] \
#     [--claim-url http://127.0.0.1:4210/demo/slots/claim] \
#     [--admit-url http://127.0.0.1:4210/demo/admit] \
#     [--routes-origin http://127.0.0.1:8080]
#
# Generates three fresh disposable Ed25519 keys: A (a Space root), T (a Thread root) and J
# (a joiner), and admits all three. A prepares a bounded Space with
# `Treehouse.Space.prepare_bounded_creation/3`, claims a slot with its genesis and relays the
# prepared ops as `demo-slot-root`; T does the same for a bounded Thread. A lists the Thread,
# invites J, and admits J with J's own signed acceptance; T grants J `post`. J pulls both
# slots under its admitted realm and posts in the Thread, and the verdict is judged over the
# pulled log by `Lattice.Authority.analyze/2`. Finally the demo founder seed from `--dir` is
# refused on both slots. Every run uses two of the 16 slots and two of the 6 hourly claim
# tokens; reset by stopping the relay and removing `<dir>/slots`.
#
# --admit-url defaults to the claim URL's origin with `/demo/admit`. --routes-origin replaces
# each slot route with `ws://<host>:<port>/ws/slot/NN`, the Caddy path. All three must be
# loopback `http://` URLs, so the smoke never targets a hosted relay over the network; inside
# the Fly VM it reaches the slots through its own loopback proxy. Argument errors exit 64
# before any network I/O; any other failure prints `DEMO_SLOT_SMOKE_FAILED <why>` and exits 1.
alias Lattice.{Authority, Identity, Log, Op, Sim, Sync}
alias Lattice.Carrier.{WebSocket, Wire}
alias Treehouse.{Invitation, Space, Thread}

Enum.each(
  [Treehouse.Space, Treehouse.Thread, Township.Matter, Toolshed.Shed, Toolshed.Tool],
  &Code.ensure_loaded!/1
)

fail = fn message ->
  IO.puts(:stderr, "DEMO_SLOT_SMOKE_FAILED #{message}")
  System.halt(1)
end

usage_fail = fn message ->
  IO.puts(:stderr, "DEMO_SLOT_SMOKE_REFUSED #{message}")
  System.halt(64)
end

{opts, rest, invalid} =
  OptionParser.parse(System.argv(),
    strict: [dir: :string, claim_url: :string, admit_url: :string, routes_origin: :string]
  )

if rest != [] or invalid != [] do
  IO.puts(
    :stderr,
    "usage: demo_slot_smoke.exs [--dir <path>] [--claim-url <loopback http url>] " <>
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

claim_uri =
  loopback_http.(
    "--claim-url",
    Keyword.get(opts, :claim_url, "http://127.0.0.1:4210/demo/slots/claim")
  )

admit_url =
  case Keyword.fetch(opts, :admit_url) do
    {:ok, url} -> url |> then(&loopback_http.("--admit-url", &1)) |> URI.to_string()
    :error -> URI.to_string(%URI{claim_uri | path: "/demo/admit", query: nil})
  end

claim_url = URI.to_string(claim_uri)

routes_origin =
  case Keyword.fetch(opts, :routes_origin) do
    {:ok, url} -> loopback_http.("--routes-origin", url)
    :error -> nil
  end

# --- the founder's seed, read before any network I/O ------------------------------------

summary =
  case File.read(Path.join(dir, "demo-endpoints.json")) do
    {:ok, json} -> Jason.decode!(json)
    {:error, reason} -> fail.("cannot read #{dir}/demo-endpoints.json: #{inspect(reason)}")
  end

founder =
  with %{"realm" => realm} <- get_in(summary, ["participants", "founder"]),
       {:ok, contents} <- File.read(Path.join([dir, "identities", "participant_founder.seed"])),
       {:ok, seed} <- Base.decode16(String.trim(contents), case: :mixed) do
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    %Identity{realm_id: realm, pub: pub, priv: priv}
  else
    _other -> fail.("cannot read the founder seed under #{dir}/identities")
  end

# --- HTTP ---------------------------------------------------------------------------------

{:ok, _apps} = Application.ensure_all_started(:inets)

http_post = fn url, body ->
  # No redirects: a loopback proxy must not bounce the POST to another host.
  case :httpc.request(
         :post,
         {String.to_charlist(url), [], ~c"application/json", Jason.encode!(body)},
         [timeout: 60_000, autoredirect: false],
         body_format: :binary
       ) do
    {:ok, {{_http, status, _reason}, _headers, response}} ->
      {status, Jason.decode(response) |> elem(1)}

    {:error, reason} ->
      fail.("#{url} unreachable: #{inspect(reason)}")
  end
end

admit = fn key ->
  case http_post.(admit_url, %{pubkey: Base.encode64(key.pub)}) do
    {200, %{"realm" => realm}} -> realm
    other -> fail.("admit refused: #{inspect(other)}")
  end
end

claim = fn genesis, product ->
  case http_post.(claim_url, %{genesis: Wire.encode_op(genesis)}) do
    {200, %{"product" => ^product, "slot" => n} = reply} ->
      label = n |> Integer.to_string() |> String.pad_leading(2, "0")
      IO.puts("CLAIMED #{product} #{label}")
      Map.put(reply, "label", label)

    {status, %{"error" => error}} ->
      fail.("claim refused #{status} #{error}")

    other ->
      fail.("claim refused #{inspect(other)}")
  end
end

# --- carrier ------------------------------------------------------------------------------

route = fn reply ->
  case routes_origin do
    %URI{host: host, port: port} ->
      {host, port, "/ws/slot/#{reply["label"]}"}

    nil ->
      uri = URI.parse(reply["url"])

      if uri.scheme == "ws" and loopback?.(uri.host) and is_integer(uri.port),
        do: {uri.host, uri.port, uri.path},
        else: fail.("slot route #{reply["url"]} is not loopback; pass --routes-origin")
  end
end

connect = fn reply, identity, realm ->
  {host, port, path} = route.(reply)

  WebSocket.connect(
    hostname: host,
    port: port,
    path: path,
    identity: identity,
    realm: realm,
    peer_realm: reply["peer_realm"],
    peer_pubkey: Base.decode64!(reply["peer_pubkey"]),
    replica: reply["replica"]
  )
end

relay_all = fn reply, identity, realm, ops ->
  conn =
    case connect.(reply, identity, realm) do
      {:ok, conn} -> conn
      {:error, reason} -> fail.("connect refused as #{realm}: #{inspect(reason)}")
    end

  conn =
    Enum.reduce(ops, conn, fn op, conn ->
      case WebSocket.relay(conn, op) do
        {:ok, %{accepted: [id]}, conn} when id == op.id -> conn
        other -> fail.("relay not accepted: #{inspect(other)}")
      end
    end)

  :ok = WebSocket.close(conn)
end

pull_log = fn reply, identity, realm ->
  case connect.(reply, identity, realm) do
    {:ok, conn} ->
      {:ok, ops, conn} = WebSocket.pull(conn, MapSet.new())
      :ok = WebSocket.close(conn)
      {log, _report} = Sync.deliver(Log.new(reply["replica"]), ops)
      log

    {:error, reason} ->
      fail.("connect refused as #{realm}: #{inspect(reason)}")
  end
end

author = fn log, who, body, cap ->
  op = Op.new(who, log.replica, Enum.sort(Log.frontier(log)), :command, body, cap: cap)
  {Log.append!(log, op), op}
end

fresh = fn ->
  {pub, priv} = :crypto.generate_key(:eddsa, :ed25519)
  %Identity{realm_id: "smoke", pub: pub, priv: priv}
end

nonce = fn -> :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false) end

# --- the run ------------------------------------------------------------------------------

a = fresh.()
t = fresh.()
j = fresh.()
_a_realm = admit.(a)
_t_realm = admit.(t)
j_realm = admit.(j)
root = "demo-slot-root"

# A's Space.
{:ok, prepared} =
  Space.prepare_bounded_creation(a, "replica:treehouse:space:" <> nonce.(), "Slot smoke")

[space_genesis, _name] = prepared.pending
{:genesis, space_cap, _policies} = space_genesis.body
space_slot = claim.(space_genesis, "space")
relay_all.(space_slot, a, root, prepared.pending)

# T's Thread, authored with Sim under T's fresh key.
thread_name = "replica:treehouse:thread:" <> nonce.() <> "#authority:bounded-continuation-v1"
sim = Sim.new(Thread, thread_name, ["creator", "joiner"], seed: "demo-slot-smoke")

sim = %{
  sim
  | realms: %{"creator" => %{t | realm_id: "creator"}, "joiner" => %{j | realm_id: "joiner"}}
}

{sim, thread_genesis} = Sim.create_replica(sim, "creator")
{sim, thread_created} = Sim.command(sim, "creator", :create_thread, ["Slot smoke"])
thread_slot = claim.(thread_genesis, "thread")
relay_all.(thread_slot, t, root, [thread_genesis, thread_created])

# A lists the Thread, invites J and admits J with J's own acceptance.
member = Base.encode64(j.pub)
space_log = Enum.reduce(prepared.pending, Log.new(prepared.replica), &Log.append!(&2, &1))

{space_log, listed} =
  author.(space_log, a, {:create_thread, [sim.replica, "Slot smoke"]}, space_cap.id)

{space_log, invite} =
  author.(space_log, a, {:issue_invitation, [member, [sim.replica]]}, space_cap.id)

acceptance = Invitation.accept(j, prepared.replica, invite)

{_space_log, admitted} =
  author.(space_log, a, {:admit_member, [invite.id, member, "member", acceptance]}, space_cap.id)

relay_all.(space_slot, a, root, [listed, invite, admitted])

# T grants J post.
{sim, _delegation} = Sim.grant(sim, "creator", "joiner", ops: [:post])
grant = Enum.find(Map.values(Sim.log(sim, "creator").ops), &match?({:grant, _}, &1.body))
relay_all.(thread_slot, t, root, [grant])

# J pulls both slots under its admitted realm and checks its membership.
joined_space = pull_log.(space_slot, j, j_realm)

unless Authority.analyze(Space, joined_space).reasons == %{} and
         member in Lattice.state(Space, joined_space).members,
       do: fail.("J is not an honored Space member")

joined_thread = pull_log.(thread_slot, j, j_realm)

grant_id =
  Enum.find_value(Map.values(joined_thread.ops), fn
    %Op{body: {:grant, %{audience: audience, id: id}}} when audience == j.pub -> id
    _other -> nil
  end) || fail.("J's grant is not in the pulled Thread")

IO.puts("JOINED")

{_thread_log, post} = author.(joined_thread, j, {:post, ["hello from a demo slot"]}, grant_id)
relay_all.(thread_slot, j, j_realm, [post])
IO.puts("POSTED accepted #{post.id}")

judged = pull_log.(thread_slot, t, root)

cond do
  not Map.has_key?(judged.ops, post.id) ->
    fail.("the post is not in the pulled Thread")

  Map.has_key?(Authority.analyze(Thread, judged).reasons, post.id) ->
    fail.("the post was not honored")

  true ->
    IO.puts("VERDICT honored")
end

# The public founder seed reaches neither slot, under any realm.
for reply <- [space_slot, thread_slot],
    realm <- [
      founder.realm_id,
      "demo-key-" <> Base.url_encode64(founder.pub, padding: false),
      root
    ] do
  case connect.(reply, founder, realm) do
    {:error, {:peer_error, "unauthenticated"}} -> :ok
    other -> fail.("the founder seed was not refused as #{realm}: #{inspect(other)}")
  end
end

case http_post.(admit_url, %{pubkey: Base.encode64(founder.pub)}) do
  {409, %{"error" => "key_in_use"}} -> IO.puts("FOUNDER unauthenticated")
  other -> fail.("the founder key was admitted: #{inspect(other)}")
end

IO.puts("DEMO_SLOT_SMOKE_OK")
