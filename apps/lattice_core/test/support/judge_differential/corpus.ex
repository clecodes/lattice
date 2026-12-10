defmodule JudgeDifferential.Json do
  @moduledoc """
  Deterministic JSON text for the differential corpus. Map keys are sorted, and a
  `{:raw, text}` node is emitted verbatim so a frame can carry a token the BEAM
  encoder never produces.
  """

  @spec encode(term()) :: binary()
  def encode({:raw, text}) when is_binary(text), do: text
  def encode(nil), do: "null"
  def encode(true), do: "true"
  def encode(false), do: "false"
  def encode(value) when is_integer(value), do: Integer.to_string(value)
  def encode(value) when is_binary(value), do: Jason.encode!(value)

  def encode(value) when is_list(value),
    do: "[" <> Enum.map_join(value, ",", &encode/1) <> "]"

  def encode(value) when is_map(value) do
    body =
      value
      |> Enum.sort_by(fn {key, _} -> key end)
      |> Enum.map_join(",", fn {key, item} -> Jason.encode!(key) <> ":" <> encode(item) end)

    "{" <> body <> "}"
  end
end

defmodule JudgeDifferential.Corpus do
  @moduledoc """
  Builds the differential corpus: small signed histories, each with one odd op, that
  the BEAM judge and the TypeScript judge are both asked to judge from the same bytes.

  Everything here is a pure function of the seed list. Choices are made by hashing a
  stable key (`pick/2`), never by a clock, a unique integer, a random identity or map
  iteration order, so a case is reproduced from its id.

  Every odd class is built on one skeleton: an honest base history, one odd op sent by
  an author who holds the right to send its honest form, then honest probe ops whose
  verdict depends on whether the odd op took effect.
  """

  alias JudgeDifferential.Json
  alias Lattice.Authority.Delegation
  alias Lattice.Canonical
  alias Lattice.Carrier.Wire
  alias Lattice.{Identity, Log, Op, Sim}

  @format 1
  @odd_classes ~w(text uint arity deps map delegation cap genesis)
  @all_classes ["baseline" | @odd_classes]
  @baseline_count 8
  @odd_count 16
  @planted_kinds ~w(decode verdict reason state crash no_result)
  @past_max "18446744073709551616"
  @uint_menu [
    9_007_199_254_740_990,
    9_007_199_254_740_991,
    9_007_199_254_740_992,
    9_007_199_254_740_993,
    9_223_372_036_854_775_807,
    9_223_372_036_854_775_808,
    18_446_744_073_709_551_614,
    18_446_744_073_709_551_615
  ]
  @text_menu [
    <<0xFF>>,
    <<0xEF, 0xBB, 0xBF, "x">>,
    <<0xC0, 0xAF>>,
    <<0xED, 0xA0, 0x80>>,
    <<"a", 0, "b">>,
    <<0xF4, 0x90, 0x80, 0x80>>,
    <<"e", 0xCC, 0x81>>,
    <<0xE2, 0x80, 0xAE, "x">>
  ]

  @doc "The odd class labels, in report order."
  @spec odd_classes() :: [String.t()]
  def odd_classes, do: @odd_classes

  @doc "Every class label, baseline first."
  @spec classes() :: [String.t()]
  def classes, do: @all_classes

  @doc "The kinds of difference the planted peer introduces, one per planted case."
  @spec planted_kinds() :: [String.t()]
  def planted_kinds, do: @planted_kinds

  @doc """
  Build the corpus for `seeds`. Options: `:classes` (labels to keep), `:case` (one id),
  `:planted` (add the six `planted` cases), `:profiles` (override the rotation, tests only).
  """
  @spec build([integer()], keyword()) :: map()
  def build(seeds, opts \\ []) do
    classes = Keyword.get(opts, :classes) || @all_classes

    cases =
      for seed <- seeds,
          class <- @all_classes,
          class in classes,
          idx <- 0..(count(class) - 1),
          do: make_case(seed, class, idx)

    cases = cases ++ if(Keyword.get(opts, :planted, false), do: planted_cases(), else: [])

    cases =
      case Keyword.get(opts, :case) do
        nil -> cases
        id -> Enum.filter(cases, &(&1["id"] == id))
      end

    wrap(cases)
  end

  @doc "The fixed `chain` cases at the given depths (run in their own peer process)."
  @spec build_chain([pos_integer()]) :: map()
  def build_chain(depths \\ [8, 32, 64, 128, 192, 256]) do
    depths
    |> Enum.with_index()
    |> Enum.map(fn {depth, idx} -> chain_case(depth, idx) end)
    |> wrap()
  end

  @doc "The corpus as the exact bytes written to the corpus file."
  @spec encode(map()) :: binary()
  def encode(corpus), do: Json.encode(corpus)

  @doc "SHA-256 hex digest of the encoded cases of one seed (or `chain`)."
  @spec digest(map(), String.t()) :: String.t()
  def digest(%{"cases" => cases}, prefix) do
    cases
    |> Enum.filter(&String.starts_with?(&1["id"], prefix <> "/"))
    |> Json.encode()
    |> then(&:crypto.hash(:sha256, &1))
    |> Base.encode16(case: :lower)
  end

  defp count("baseline"), do: @baseline_count
  defp count(_), do: @odd_count

  defp wrap(cases) do
    %{"format" => @format, "cases" => cases, "profiles" => profile_schemas(cases)}
  end

  defp profile_schemas(cases) do
    cases
    |> Enum.map(& &1["profile"])
    |> Enum.uniq()
    |> Map.new(fn profile -> {profile, %{"schema" => schema(profile)}} end)
  end

  defp schema("matter"), do: vector_schema("township_join_w0.json")
  defp schema("tool"), do: vector_schema("toolshed_custody_consent.json")
  defp schema("space"), do: nil

  defp vector_schema(file) do
    here = __DIR__
    path = Path.expand("../../../../../clients/lattice-client/test/vectors/" <> file, here)
    path |> File.read!() |> Jason.decode!() |> Map.fetch!("schema")
  end

  # --- Cases ------------------------------------------------------------------------

  @profiles ["matter", "space", "tool"]

  defp profile_for(idx), do: Enum.at(@profiles, rem(idx, length(@profiles)))

  defp make_case(seed, "baseline", idx) do
    key = "#{seed}/baseline/#{idx}"
    profile = profile_for(idx)
    w = world(profile, key)
    w = baseline_history(w, div(idx, length(@profiles)) + seed, key)
    ops = Log.topo_ops(Sim.log(w.sim, "root"))
    frames = ops |> Enum.map(&frame_text/1) |> maybe_reverse(idx)

    case_map("#{seed}/baseline/#{idx}", "baseline", profile, w.sim.replica, frames, [])
  end

  defp make_case(seed, class, idx) do
    key = "#{seed}/#{class}/#{idx}"
    profile = profile_for(idx)
    w = world(profile, key)
    targets = targets(profile, class)
    target = Enum.at(targets, rem(div(idx, length(@profiles)) + seed, length(targets)))
    tpl = template(w, target)

    built =
      class
      |> candidates(w, tpl, key, idx)
      |> Enum.find_value(&build_odd(w, &1))

    built = built || build_odd(w, Map.merge(tpl, %{post: nil, variants: []}))
    finish_case(seed, class, idx, profile, built)
  end

  defp finish_case(seed, class, idx, profile, {w, odd, spec}) do
    w = probes(w, odd)
    ops = Log.topo_ops(Sim.log(w.sim, "root"))
    odd_index = Enum.find_index(ops, &(&1.id == odd.id))
    base = Enum.map(ops, &frame_map/1)

    primary = apply_post(base, odd_index, spec.post)

    variants =
      [%{"name" => "base", "frames" => Enum.map(primary, &frame_text/1)}] ++
        Enum.map(spec.variants, fn {name, transform} ->
          frames = apply_post(base, odd_index, transform)
          %{"name" => name, "frames" => Enum.map(frames, &frame_text/1)}
        end)

    %{
      "id" => "#{seed}/#{class}/#{idx}",
      "class" => class,
      "profile" => profile,
      "replica" => w.sim.replica,
      "odd" => [odd_index],
      "variants" => Enum.map(variants, &encode_variant/1)
    }
  end

  defp case_map(id, class, profile, replica, frames, odd) do
    %{
      "id" => id,
      "class" => class,
      "profile" => profile,
      "replica" => replica,
      "odd" => odd,
      "variants" => [encode_variant(%{"name" => "base", "frames" => frames})]
    }
  end

  defp encode_variant(%{"name" => name, "frames" => frames}),
    do: %{"name" => name, "frames" => Enum.map(frames, &Base.encode64/1)}

  defp maybe_reverse(frames, idx),
    do: if(rem(idx, 4) == 3, do: Enum.reverse(frames), else: frames)

  # Which honest history each planted kind is built on. The reason case needs a history
  # with a quarantined op to change the reason of.
  @planted_history [0, 1, 3, 0, 0, 0]

  defp planted_cases do
    for {kind, idx} <- Enum.with_index(@planted_kinds) do
      key = "planted/#{idx}"
      w = world("matter", key)
      w = baseline_history(w, Enum.at(@planted_history, idx), key)
      frames = w.sim |> Sim.log("root") |> Log.topo_ops() |> Enum.map(&frame_text/1)
      case_map("planted/#{kind}/#{idx}", "planted", "matter", w.sim.replica, frames, [])
    end
  end

  defp apply_post(base, _odd_index, nil), do: base

  defp apply_post(base, odd_index, transform) do
    base
    |> Enum.with_index()
    |> Enum.map(fn
      {frame, ^odd_index} -> transform.(frame)
      {frame, _} -> frame
    end)
  end

  # A frame is a map until it is rendered. A transform may return text instead (a
  # byte-level change such as a BOM), so `frame_text/1` accepts both.
  defp frame_map(%Op{} = op), do: Wire.encode_op(op)
  defp frame_text(%Op{} = op), do: op |> frame_map() |> Json.encode()
  defp frame_text(text) when is_binary(text), do: text
  defp frame_text(map) when is_map(map), do: Json.encode(map)

  # --- Deterministic choice ---------------------------------------------------------

  defp pick(key, n) when n > 0 do
    <<head::unsigned-64, _::binary>> = :crypto.hash(:sha256, key)
    rem(head, n)
  end

  defp choose(list, key), do: Enum.at(list, pick(key, length(list)))

  # --- The worlds --------------------------------------------------------------------
  #
  # Every profile has the same four realms. `root` founds the replica, `clerk` holds the
  # profile's role after a transfer, `member` holds a plain delegation, `other` holds nothing.

  defp cfg("matter") do
    %{
      module: Township.Matter,
      prefix: "replica:matter:jd-",
      role: :clerk,
      member_ops: [:post, :admit, :set_summary],
      clerk_ops: [:close_matter, :reopen_matter, :set_title, :post],
      grant_ops: [:post],
      m1: {"member", :post, ["odd"]},
      m2: {"member", :admit, ["bob"]},
      c1: {"clerk", :set_title, ["odd title"]},
      c2: {"clerk", :close_matter, []},
      r1: {"root", :link_election, ["digest"]},
      r2: {"root", :admit, ["alice"]},
      probe_c: {"clerk", :reopen_matter, []},
      probe_r: {"root", :set_title, ["probe title"]},
      extra: {"member", :set_summary, ["summary"]},
      request: {:post, ["asked"]},
      other_post: {:post, ["via odd"]}
    }
  end

  defp cfg("tool") do
    %{
      module: Toolshed.Tool,
      prefix: "replica:tool:jd-",
      role: :custody,
      member_ops: [:note_condition],
      clerk_ops: [:describe, :note_condition],
      grant_ops: [:note_condition],
      m1: {"member", :note_condition, ["odd"]},
      m2: {"member", :note_condition, ["bob"]},
      c1: {"clerk", :describe, ["odd description"]},
      c2: {"clerk", :note_condition, ["worn"]},
      r1: {"root", :describe, ["link"]},
      r2: {"root", :describe, ["first"]},
      probe_c: {"clerk", :note_condition, ["probe"]},
      probe_r: {"root", :describe, ["probe description"]},
      extra: {"member", :note_condition, ["more"]},
      request: {:note_condition, ["asked"]},
      other_post: {:note_condition, ["via odd"]}
    }
  end

  defp cfg("space") do
    %{
      module: Treehouse.Space,
      prefix: "replica:treehouse:space:jd",
      role: :admin,
      member_ops: [:create_thread, :issue_invitation],
      clerk_ops: [:create_space, :create_thread, :issue_invitation, :revoke_invitation],
      grant_ops: [:create_thread],
      m1: {"clerk", :create_thread, ["thread-ref", "title"]},
      m2: {"clerk", :issue_invitation, ["recipient", []]},
      c1: {"clerk", :create_space, ["odd name"]},
      c2: {"clerk", :revoke_invitation, ["invitation"]},
      r1: {"clerk", :create_space, ["link"]},
      r2: {"clerk", :create_space, ["first"]},
      probe_c: {"clerk", :create_thread, ["probe-ref", "probe"]},
      probe_r: {"member", :create_thread, ["member-ref", "member"]},
      extra: {"member", :create_thread, ["more-ref", "more"]},
      request: {:create_thread, ["req-ref", "asked"]},
      other_post: {:create_thread, ["odd-ref", "via odd"]}
    }
  end

  defp world(profile, key) do
    cfg = cfg(profile)
    tag = key |> then(&:crypto.hash(:sha256, &1)) |> Base.url_encode64(padding: false)
    replica = cfg.prefix <> binary_part(tag, 0, 12)
    sim = Sim.new(cfg.module, replica, ~w(root clerk member other), seed: "jd:" <> key)

    {sim, _} =
      Sim.create_replica(sim, "root",
        policies: %{cfg.role => %{successor: "member", dormant_ticks: 3}}
      )

    {sim, d_clerk} = Sim.transfer(sim, "root", "clerk", cfg.role, ops: cfg.clerk_ops)
    {sim, d_member} = Sim.grant(sim, "root", "member", ops: cfg.member_ops, roles: [])
    sim = Sim.sync_all(sim)
    {sim, _} = run_cmd(sim, cfg.m1)
    {sim, _} = run_cmd(sim, cfg.r2)
    sim = Sim.sync_all(sim)
    {sim, _} = run_cmd(sim, cfg.c2)
    sim = Sim.sync_all(sim)
    %{sim: sim, d_clerk: d_clerk, d_member: d_member, profile: profile, cfg: cfg}
  end

  defp run_cmd(sim, {realm, cmd, args}), do: Sim.command(sim, realm, cmd, args)

  defp baseline_history(w, idx, key) do
    sim = baseline_step(w, rem(idx, 8), key)
    %{w | sim: Sim.sync_all(sim)}
  end

  defp baseline_step(w, 0, _key), do: w.sim

  defp baseline_step(w, 1, _key) do
    {sim, _} = run_cmd(w.sim, w.cfg.r1)
    {sim, _} = run_cmd(sim, w.cfg.extra)
    sim
  end

  defp baseline_step(w, 2, _key) do
    sim = Sim.sync_all(w.sim)

    {sim, _} =
      Sim.transfer(sim, "clerk", "other", w.cfg.role, ops: w.cfg.clerk_ops)

    sim = Sim.sync_all(sim)
    {sim, _} = run_cmd(sim, put_elem(w.cfg.probe_c, 0, "other"))
    sim
  end

  defp baseline_step(w, 3, _key) do
    {sim, _} = Sim.revoke(w.sim, "root", w.d_member.id)
    sim = Sim.sync_all(sim)
    {sim, _} = run_cmd(sim, w.cfg.extra)
    sim
  end

  defp baseline_step(w, 4, _key) do
    {sim, _} = Sim.beacon(w.sim, "root", 2)
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.grant(sim, "root", "other", ops: w.cfg.grant_ops, roles: [], expires_epoch: 1)
    sim = Sim.sync_all(sim)
    {sim, _} = Sim.beacon(sim, "root", 3)
    sim = Sim.sync_all(sim)
    {sim, _} = run_cmd(sim, put_elem(w.cfg.extra, 0, "other"))
    sim
  end

  defp baseline_step(w, 5, _key) do
    {sim, _} = Sim.heartbeat(w.sim, "clerk", w.cfg.role, 4)
    {sim, _} = run_cmd(sim, w.cfg.extra)
    {sim, _} = Sim.succeed(sim, "member", w.cfg.role, at_tick: 99)
    sim
  end

  defp baseline_step(w, 6, _key) do
    {sim, _} = run_cmd(w.sim, w.cfg.probe_r)
    {sim, _} = run_cmd(sim, w.cfg.r1)
    {sim, _} = Sim.request(sim, "member", "ref", w.cfg.request)
    sim
  end

  defp baseline_step(w, 7, _key) do
    sim = Sim.partition(w.sim, "clerk", "member")
    {sim, _} = run_cmd(sim, w.cfg.extra)
    {sim, _} = run_cmd(sim, w.cfg.probe_c)
    Sim.heal(sim, "clerk", "member")
  end

  # --- Templates: the honest form of each target ------------------------------------

  defp targets(_profile, "text"), do: ~w(post admit set_title link request tombstone grant)a
  defp targets(_profile, "genesis"), do: [:genesis]
  defp targets(_profile, "delegation"), do: ~w(grant transfer succeed genesis)a

  defp targets(_profile, "cap"),
    do: ~w(post admit close grant transfer revoke heartbeat beacon tombstone request)a

  defp targets(_profile, "deps"), do: ~w(post admit set_title close)a
  defp targets(_profile, "map"), do: ~w(post grant genesis transfer)a

  defp targets(_profile, _class),
    do:
      ~w(post admit set_title close link grant transfer revoke heartbeat beacon succeed genesis tombstone request)a

  defp command_template(w, {realm, cmd, args}) do
    {_scratch, op} = Sim.command(w.sim, realm, cmd, args)
    %{author: realm, kind: op.kind, body: op.body, cap: op.cap, deps: op.deps, target: cmd}
  end

  defp authority_template(w, realm, kind, body, cap \\ nil) do
    {_scratch, op} = Sim.append(w.sim, realm, kind, body, cap: cap)
    %{author: realm, kind: kind, body: op.body, cap: cap, deps: op.deps, target: kind}
  end

  defp template(w, :post), do: tag(command_template(w, w.cfg.m1), :post)
  defp template(w, :admit), do: tag(command_template(w, w.cfg.m2), :admit)
  defp template(w, :set_title), do: tag(command_template(w, w.cfg.c1), :set_title)
  defp template(w, :close), do: tag(command_template(w, w.cfg.c2), :close)
  defp template(w, :link), do: tag(command_template(w, w.cfg.r1), :link)

  defp template(w, :grant) do
    d =
      delegation(w, "root", "other",
        parent: w.sim.caps["root"] |> hd(),
        ops: w.cfg.grant_ops
      )

    tag(authority_template(w, "root", :authority, {:grant, d}), :grant)
  end

  defp template(w, :transfer) do
    d =
      delegation(w, "clerk", "other",
        parent: w.d_clerk,
        ops: Enum.take(w.cfg.clerk_ops, 1),
        roles: [w.cfg.role]
      )

    tag(authority_template(w, "clerk", :authority, {:transfer, w.cfg.role, d, 5}), :transfer)
  end

  defp template(w, :revoke),
    do: tag(authority_template(w, "root", :authority, {:revoke, w.d_member.id}), :revoke)

  defp template(w, :heartbeat),
    do: tag(authority_template(w, "clerk", :authority, {:heartbeat, w.cfg.role, 5}), :heartbeat)

  defp template(w, :beacon),
    do: tag(authority_template(w, "root", :authority, {:beacon, 3}), :beacon)

  defp template(w, :succeed) do
    d =
      delegation(w, "member", "member",
        parent: nil,
        ops: Enum.take(w.cfg.clerk_ops, 1),
        roles: [w.cfg.role]
      )

    tag(authority_template(w, "member", :authority, {:succeed, w.cfg.role, d, 9}), :succeed)
  end

  defp template(w, :genesis) do
    root = Sim.identity(w.sim, "root")
    d = Delegation.genesis(root, w.sim.replica, ops: w.cfg.member_ops, roles: [w.cfg.role])
    policies = %{w.cfg.role => %{successor: Sim.identity(w.sim, "other").pub, dormant_ticks: 2}}
    tag(authority_template(w, "root", :authority, {:genesis, d, policies}), :genesis)
  end

  defp template(w, :tombstone),
    do: tag(authority_template(w, "root", :tombstone, nil), :tombstone)

  defp template(w, :request) do
    {cmd, args} = w.cfg.request
    tag(authority_template(w, "member", :inbox, {:request, "ref", {cmd, args}}), :request)
  end

  defp tag(tpl, name), do: %{tpl | target: name}

  defp delegation(w, issuer, audience, opts) do
    parent = Keyword.fetch!(opts, :parent)

    Delegation.new(Sim.identity(w.sim, issuer), w.sim.replica, Sim.identity(w.sim, audience).pub,
      ops: Keyword.get(opts, :ops, []),
      roles: Keyword.get(opts, :roles, []),
      live: false,
      parent_id: parent && parent.id,
      expires_epoch: Keyword.get(opts, :expires_epoch)
    )
  end

  # Signs a delegation over arbitrary field values, so its signature verifies over the
  # odd term's own canonical bytes.
  defp resign(w, issuer_realm, base, fields) do
    issuer = Sim.identity(w.sim, issuer_realm)

    d =
      Map.merge(
        %{
          replica: base.replica,
          issuer: base.issuer,
          audience: base.audience,
          parent_id: base.parent_id,
          ops: base.ops,
          roles: base.roles,
          live: base.live,
          expires_epoch: base.expires_epoch
        },
        fields
      )

    bytes =
      Canonical.delegation_bytes(
        d.replica,
        d.issuer,
        d.audience,
        d.parent_id,
        d.ops,
        d.roles,
        d.live,
        d.expires_epoch
      )

    struct!(
      Delegation,
      Map.merge(d, %{
        id: :crypto.hash(:sha256, bytes) |> Base.url_encode64(padding: false),
        sig: Identity.sign(issuer, bytes)
      })
    )
  end

  defp find_delegation(body) when is_tuple(body),
    do: body |> Tuple.to_list() |> Enum.find_value(&find_delegation/1)

  defp find_delegation(%Delegation{} = d), do: d
  defp find_delegation(_), do: nil

  # --- Building the odd op ----------------------------------------------------------

  defp build_odd(w, spec) do
    identity = Sim.identity(w.sim, spec.author)
    log = Sim.log(w.sim, spec.author)
    deps = Map.get(spec, :deps_override) || Log.frontier(log)
    op = Op.new(identity, w.sim.replica, deps, spec.kind, spec.body, cap: spec.cap)
    _ = Wire.encode_op(op)
    true = Op.valid?(op)
    sim = %{w.sim | logs: Map.put(w.sim.logs, spec.author, Log.append!(log, op))}
    {%{w | sim: Sim.sync_all(sim)}, op, spec}
  rescue
    _error in [ArgumentError, MatchError, FunctionClauseError, KeyError] -> nil
  end

  defp probes(w, odd) do
    sim = w.sim
    {sim, _} = run_cmd(sim, w.cfg.extra)
    {sim, _} = run_cmd(sim, w.cfg.probe_c)
    {sim, _} = run_cmd(sim, w.cfg.probe_r)
    sim = probe_for_odd_delegation(sim, w, odd)
    %{w | sim: Sim.sync_all(sim)}
  end

  defp probe_for_odd_delegation(sim, w, odd) do
    case find_delegation(odd.body) do
      %Delegation{id: id} when is_binary(id) ->
        {cmd, args} = w.cfg.other_post
        {sim, _} = Sim.append(sim, "other", :command, {cmd, args}, cap: id)
        sim

      _ ->
        sim
    end
  end

  # --- Candidates per class ----------------------------------------------------------

  defp candidates("text", w, tpl, key, idx) do
    pre = text_pre(tpl, key)
    post = text_post(idx, key)

    if rem(idx, 2) == 0,
      do: Enum.map(pre, &(Map.merge(tpl, Map.put(&1, :post, nil)) |> Map.put(:variants, []))),
      else: [Map.merge(tpl, %{post: post, variants: []}) | tail_with(w, pre, tpl)]
  end

  defp candidates("uint", w, tpl, key, idx) do
    menu = Enum.map(0..2, fn i -> choose(@uint_menu, "#{key}/u#{i}") end)

    pre =
      Enum.flat_map(menu, fn value ->
        [uint_expiry(w, tpl, value), replace_term(tpl, :int, value)]
      end)

    post =
      if rem(idx, 2) == 1, do: [Map.merge(tpl, %{post: uint_post(key), variants: []})], else: []

    post ++ Enum.reject(pre, &is_nil/1) ++ [Map.merge(tpl, %{post: nil, variants: []})]
  end

  defp candidates("arity", _w, tpl, key, _idx) do
    term = [tpl.body, tpl.cap]

    for {path, size} <- tuple_paths(term),
        change <- [:grow, :shrink],
        size > 0 or change == :grow do
      [body, cap] = change_arity(term, path, change, key)
      Map.merge(tpl, %{body: body, cap: cap, post: nil, variants: []})
    end
    |> rotate(key)
  end

  defp candidates("deps", w, tpl, key, _idx) do
    ids = Log.frontier(Sim.log(w.sim, tpl.author))
    genesis = w.sim |> Sim.log(tpl.author) |> Log.topo_ops() |> hd()
    deps = Enum.uniq(Enum.sort([genesis.id | ids]))
    deps = if length(deps) < 2, do: Enum.uniq(deps ++ [w.d_member.id]), else: deps

    [
      Map.merge(tpl, %{
        deps_override: deps,
        post: nil,
        variants: [
          {"deps_reversed", &deps_transform(&1, :reverse)},
          {"deps_repeated", &deps_transform(&1, :repeat)}
        ]
      })
      | [] ++ [key |> then(fn _ -> Map.merge(tpl, %{post: nil, variants: []}) end)]
    ]
  end

  defp candidates("map", w, tpl, key, idx) do
    odd = map_pre(w, tpl, key, idx)

    variants = [
      {"map_permuted", &map_transform(&1, :permute)},
      {"map_repeated", &map_transform(&1, :repeat)}
    ]

    [
      Map.merge(odd, %{post: nil, variants: variants}),
      Map.merge(tpl, %{post: nil, variants: variants})
    ]
  end

  defp candidates("delegation", w, tpl, key, idx) do
    d = find_delegation(tpl.body)
    post = delegation_post(idx, key)

    pre = delegation_pre(w, tpl, d, key)

    [Map.merge(tpl, %{post: post, variants: []}) | pre]
    |> then(fn list -> if rem(idx, 2) == 0, do: tl(list) ++ [hd(list)], else: list end)
  end

  defp candidates("cap", w, tpl, key, _idx) do
    id = w.d_member.id

    menu = [
      7,
      [id],
      {id},
      %{"c" => id},
      :cap,
      true,
      near_miss(id),
      w.d_clerk.id,
      [[id]],
      "",
      id <> " " <> id,
      <<0xFF, 0xFE>>
    ]

    menu
    |> Enum.map(&Map.merge(tpl, %{cap: &1, post: nil, variants: []}))
    |> rotate(key)
  end

  defp candidates("genesis", w, tpl, key, idx) do
    genesis_variants(w, tpl, key, idx)
  end

  defp tail_with(_w, pre, tpl),
    do: Enum.map(pre, &Map.merge(tpl, Map.merge(&1, %{post: nil, variants: []})))

  defp rotate(list, key) when list != [] do
    n = pick(key <> "/rot", length(list))
    {a, b} = Enum.split(list, n)
    b ++ a
  end

  defp rotate([], _key), do: []

  # --- Generic term editing ---------------------------------------------------------

  defp leaves(term, path \\ [])

  defp leaves(term, path) when is_tuple(term),
    do: indexed(Tuple.to_list(term), :t, path)

  defp leaves(term, path) when is_list(term), do: indexed(term, :l, path)

  defp leaves(term, path) when is_map(term) and not is_struct(term),
    do: Enum.flat_map(term, fn {k, v} -> leaves(v, [{:m, k} | path]) end)

  defp leaves(term, path), do: [{Enum.reverse(path), term}]

  defp indexed(items, tag, path) do
    items
    |> Enum.with_index()
    |> Enum.flat_map(fn {item, i} -> leaves(item, [{tag, i} | path]) end)
  end

  defp put_at(_term, [], value), do: value

  defp put_at(term, [{:t, i} | rest], value) when is_tuple(term),
    do: put_elem(term, i, put_at(elem(term, i), rest, value))

  defp put_at(term, [{:l, i} | rest], value) when is_list(term),
    do: List.update_at(term, i, &put_at(&1, rest, value))

  defp put_at(term, [{:m, k} | rest], value) when is_map(term),
    do: Map.update!(term, k, &put_at(&1, rest, value))

  defp get_at(term, []), do: term
  defp get_at(term, [{:t, i} | rest]), do: get_at(elem(term, i), rest)
  defp get_at(term, [{:l, i} | rest]), do: get_at(Enum.at(term, i), rest)
  defp get_at(term, [{:m, k} | rest]), do: get_at(Map.fetch!(term, k), rest)

  defp leaf_kind(value) when is_integer(value), do: :int
  defp leaf_kind(value) when is_binary(value), do: :bin
  defp leaf_kind(value) when is_nil(value) or is_boolean(value), do: nil
  defp leaf_kind(value) when is_atom(value), do: :atom
  defp leaf_kind(_), do: :other

  # Replaces one leaf of `{body, cap}` with `value`. The leaf is an existing leaf of
  # `kind` when there is one, else the first leaf of a kind that can stand in for it.
  defp replace_term(tpl, kind, value) do
    all = leaves({tpl.body, tpl.cap})

    chosen =
      Enum.find(all, fn {_p, v} -> leaf_kind(v) == kind end) ||
        Enum.find(all, fn {_p, v} -> leaf_kind(v) == :bin end) ||
        Enum.find(all, fn {_p, v} -> leaf_kind(v) == nil end)

    case chosen do
      nil ->
        nil

      {path, _} ->
        {body, cap} = put_at({tpl.body, tpl.cap}, path, value)
        Map.merge(tpl, %{body: body, cap: cap, post: nil, variants: []})
    end
  end

  defp tuple_paths(term, path \\ [])

  defp tuple_paths(term, path) when is_tuple(term) do
    own = [{Enum.reverse(path), tuple_size(term)}]

    nested =
      term
      |> Tuple.to_list()
      |> Enum.with_index()
      |> Enum.flat_map(fn {item, i} -> tuple_paths(item, [{:t, i} | path]) end)

    own ++ nested
  end

  defp tuple_paths(term, path) when is_list(term),
    do:
      term
      |> Enum.with_index()
      |> Enum.flat_map(fn {i, n} -> tuple_paths(i, [{:l, n} | path]) end)

  defp tuple_paths(_term, _path), do: []

  defp change_arity(term, path, :grow, key) do
    extra = choose([nil, 0, "x", :extra], key <> "/extra")
    tuple = get_at(term, path)
    put_at(term, path, Tuple.insert_at(tuple, tuple_size(tuple), extra))
  end

  defp change_arity(term, path, :shrink, _key) do
    tuple = get_at(term, path)
    put_at(term, path, tuple |> Tuple.to_list() |> Enum.drop(-1) |> List.to_tuple())
  end

  # --- Class: text -------------------------------------------------------------------

  defp text_pre(tpl, key) do
    all = leaves({tpl.body, tpl.cap})
    bins = for {p, v} <- all, is_binary(v), do: p
    nils = for {p, nil} <- all, do: p
    targets = bins ++ nils

    for {path, i} <- Enum.with_index(targets), odd <- [choose(@text_menu, "#{key}/#{i}")] do
      {body, cap} = put_at({tpl.body, tpl.cap}, path, odd)
      %{body: body, cap: cap}
    end
    |> rotate(key)
  end

  defp text_post(idx, key) do
    kind =
      Enum.at(~w(bom surrogate sig_padding author_padding sig_whitespace)a, rem(div(idx, 2), 5))

    fn frame -> text_transform(kind, frame, key) end
  end

  defp text_transform(:bom, frame, _key), do: "﻿" <> frame_text(frame)

  defp text_transform(:surrogate, frame, _key) do
    body =
      rewrite_wire(frame["body"], fn
        ["atom", _name] -> ["atom", {:raw, ~s("\\ud800")}]
        other -> other
      end)

    Map.put(frame, "body", body)
  end

  defp text_transform(:sig_padding, frame, _key),
    do: Map.update!(frame, "sig", &String.trim_trailing(&1, "="))

  defp text_transform(:author_padding, frame, _key),
    do: Map.update!(frame, "author", &String.trim_trailing(&1, "="))

  defp text_transform(:sig_whitespace, frame, _key),
    do: Map.update!(frame, "sig", &(&1 <> "\n"))

  # --- Class: uint -------------------------------------------------------------------

  defp uint_expiry(w, tpl, value) do
    case find_delegation(tpl.body) do
      %Delegation{} = d ->
        issuer = if tpl.author == "member", do: "member", else: tpl.author
        odd = resign(w, issuer, d, %{expires_epoch: value})
        body = replace_delegation(tpl.body, odd)
        Map.merge(tpl, %{body: body, post: nil, variants: []})

      nil ->
        nil
    end
  end

  defp replace_delegation(body, odd) do
    body
    |> Tuple.to_list()
    |> Enum.map(fn
      %Delegation{} -> odd
      other -> other
    end)
    |> List.to_tuple()
  end

  defp uint_post(key) do
    kind = choose([:raw_numbers, :past_max], key <> "/uint_post")

    fn frame ->
      %{frame | "body" => uint_wire(frame["body"], kind), "cap" => uint_wire(frame["cap"], kind)}
    end
  end

  defp uint_wire(term, :raw_numbers) do
    rewrite_wire(term, fn
      ["int", v] when is_integer(v) -> ["int", {:raw, Integer.to_string(v)}]
      ["int", v] when is_binary(v) -> ["int", {:raw, v}]
      other -> other
    end)
  end

  defp uint_wire(term, :past_max) do
    rewrite_wire(term, fn
      ["int", _] -> ["int", @past_max]
      ["bin", _] -> ["int", @past_max]
      other -> other
    end)
  end

  # --- Class: deps / map transforms --------------------------------------------------

  defp deps_transform(frame, :reverse), do: Map.update!(frame, "deps", &Enum.reverse/1)

  defp deps_transform(frame, :repeat),
    do: Map.update!(frame, "deps", fn deps -> deps ++ Enum.take(deps, 1) end)

  defp map_transform(frame, mode) do
    %{frame | "body" => map_wire(frame["body"], mode), "cap" => map_wire(frame["cap"], mode)}
  end

  defp map_wire(term, mode) do
    rewrite_wire(term, fn
      ["map", pairs] when is_list(pairs) -> ["map", shuffle(pairs, mode)]
      ["mapset", items] when is_list(items) -> ["mapset", shuffle(items, mode)]
      ["delegation", d] when is_map(d) -> ["delegation", shuffle_names(d, mode)]
      other -> other
    end)
  end

  defp shuffle(items, :permute), do: Enum.reverse(items)
  defp shuffle(items, :repeat), do: items ++ Enum.take(items, 1)

  defp shuffle_names(d, mode) do
    Enum.reduce(["ops", "roles"], d, fn name, acc ->
      case acc do
        %{^name => list} when is_list(list) -> Map.put(acc, name, shuffle(list, mode))
        _ -> acc
      end
    end)
  end

  defp map_pre(w, tpl, key, idx) do
    mixed = %{"b" => 1, 3 => "x", nil => 2, true => 0, post: 7}

    cond do
      tpl.target == :genesis ->
        {:genesis, d, policies} = tpl.body
        body = {:genesis, d, Map.merge(policies, %{"extra" => 1, 7 => mixed})}
        Map.merge(tpl, %{body: body})

      tpl.target == :post and rem(idx, 2) == 0 ->
        Map.merge(tpl, %{body: {:post, [mixed]}})

      find_delegation(tpl.body) != nil ->
        d = find_delegation(tpl.body)

        odd =
          resign(w, tpl.author, d, %{ops: MapSet.new(w.cfg.member_ops)})

        Map.merge(tpl, %{body: replace_delegation(tpl.body, odd)})

      true ->
        _ = key
        tpl
    end
  end

  # --- Class: delegation -------------------------------------------------------------

  defp delegation_pre(w, tpl, %Delegation{} = d, key) do
    near = near_miss(d.id)

    fields =
      [
        %{issuer: binary_part(d.issuer, 0, 31)},
        %{issuer: d.issuer <> <<0>>},
        %{audience: binary_part(d.audience, 0, 31)},
        %{audience: d.audience <> <<0>>},
        %{ops: MapSet.new(["post"])},
        %{ops: MapSet.new([5])},
        %{roles: MapSet.new(["clerk"])},
        %{roles: MapSet.new([nil])},
        %{parent_id: near},
        %{parent_id: d.id},
        %{parent_id: ""},
        %{parent_id: 5},
        %{live: nil},
        %{live: "yes"},
        %{expires_epoch: 0},
        %{expires_epoch: 18_446_744_073_709_551_615}
      ]

    fields
    |> Enum.map(fn f ->
      try do
        odd = resign(w, tpl.author, d, f)
        Map.merge(tpl, %{body: replace_delegation(tpl.body, odd), post: nil, variants: []})
      rescue
        _ -> nil
      end
    end)
    |> Enum.reject(&is_nil/1)
    |> rotate(key)
    |> Kernel.++(role_atom_candidates(tpl))
  end

  defp delegation_pre(_w, tpl, nil, _key), do: [Map.merge(tpl, %{post: nil, variants: []})]

  defp role_atom_candidates(%{body: {tag, role, d, tick}} = tpl) when tag in [:transfer] do
    [
      Map.merge(tpl, %{body: {tag, "clerk", d, tick}, post: nil, variants: []}),
      Map.merge(tpl, %{body: {tag, 5, d, tick}, post: nil, variants: []})
    ] ++ if(role, do: [], else: [])
  end

  defp role_atom_candidates(%{body: {:succeed, _role, d, tick}} = tpl),
    do: [Map.merge(tpl, %{body: {:succeed, "clerk", d, tick}, post: nil, variants: []})]

  defp role_atom_candidates(_tpl), do: []

  defp delegation_post(idx, key) do
    kinds = ~w(drop extra empty_ops wrong_type)a
    kind = Enum.at(kinds, rem(div(idx, 2), length(kinds)))

    fn frame ->
      body =
        rewrite_wire(frame["body"], fn
          ["delegation", d] when is_map(d) -> ["delegation", delegation_edit(d, kind, key)]
          other -> other
        end)

      Map.put(frame, "body", body)
    end
  end

  defp delegation_edit(d, :drop, key) do
    names = d |> Map.keys() |> Enum.sort()
    Map.delete(d, choose(names, key <> "/drop"))
  end

  defp delegation_edit(d, :extra, _key), do: Map.put(d, "extra", 1)
  defp delegation_edit(d, :empty_ops, _key), do: Map.put(d, "ops", [])
  defp delegation_edit(d, :wrong_type, _key), do: Map.put(d, "ops", "post")

  # --- Class: genesis ----------------------------------------------------------------

  defp genesis_variants(w, tpl, key, idx) do
    root = Sim.identity(w.sim, "root")
    other = Sim.identity(w.sim, "other")
    r = w.cfg.role
    good = %{r => %{successor: Sim.identity(w.sim, "member").pub, dormant_ticks: 2}}

    menu = [
      {"root", root, good},
      {"root", root, %{}},
      {"root", root, []},
      {"root", root, nil},
      {"root", root, %{Atom.to_string(r) => %{}}},
      {"root", root, %{r => %{}}},
      {"root", root, %{r => %{successor: "x", dormant_ticks: 1}}},
      {"root", root, %{r => %{successor: other.pub, dormant_ticks: 18_446_744_073_709_551_615}}},
      {"other", other, good},
      {"other", other, %{}},
      {"other", other, 7},
      {"member", Sim.identity(w.sim, "member"), good}
    ]

    {author, identity, policies} = Enum.at(menu, rem(idx + pick(key, 3), length(menu)))
    d = Delegation.genesis(identity, w.sim.replica, ops: w.cfg.member_ops, roles: [w.cfg.role])

    odd =
      Map.merge(tpl, %{author: author, body: {:genesis, d, policies}, post: nil, variants: []})

    rest = menu |> Enum.map(fn {a, i, p} -> genesis_spec(w, tpl, a, i, p) end)
    [odd | rotate(rest, key)]
  end

  defp genesis_spec(w, tpl, author, identity, policies) do
    d = Delegation.genesis(identity, w.sim.replica, ops: w.cfg.grant_ops, roles: [w.cfg.role])
    Map.merge(tpl, %{author: author, body: {:genesis, d, policies}, post: nil, variants: []})
  end

  defp near_miss(id) when is_binary(id) do
    last = String.last(id)
    swapped = if last == "A", do: "B", else: "A"
    String.slice(id, 0, byte_size(id) - 1) <> swapped
  end

  # Applies `fun` to every wire node of a frame field, children first.
  defp rewrite_wire([tag, items], fun) when tag in ["list", "tuple", "mapset"] and is_list(items),
    do: fun.([tag, Enum.map(items, &rewrite_wire(&1, fun))])

  defp rewrite_wire(["map", pairs], fun) when is_list(pairs) do
    pairs =
      Enum.map(pairs, fn
        [k, v] -> [rewrite_wire(k, fun), rewrite_wire(v, fun)]
        other -> other
      end)

    fun.(["map", pairs])
  end

  defp rewrite_wire(other, fun), do: fun.(other)

  # --- Chain -------------------------------------------------------------------------

  defp chain_case(depth, idx) do
    key = "chain/#{idx}"
    replica = "replica:matter:jd-chain-#{depth}"
    names = ["root" | Enum.map(1..depth, &"r#{&1}")]
    sim = Sim.new(Township.Matter, replica, names, seed: "jd:" <> key)
    {sim, _} = Sim.create_replica(sim, "root")
    sim = chain_grants(sim, names)
    leaf = List.last(names)
    {sim, _} = Sim.command(sim, leaf, :post, ["deep"])
    sim = Sim.sync(sim, leaf, "root")
    sim = dependency_chain(sim, depth)
    ops = Log.topo_ops(Sim.log(sim, "root"))
    frames = Enum.map(ops, &frame_text/1)
    case_map("chain/chain/#{idx}", "chain", "matter", sim.replica, frames, [length(frames) - 1])
  end

  # Each grant is passed on to the next issuer alone: a whole-network sync after every
  # link would make building a deep chain cubic.
  defp chain_grants(sim, names) do
    names
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.reduce(sim, fn [from, to], acc ->
      {acc, _} = Sim.grant(acc, from, to, ops: [:post], roles: [])
      Sim.sync(acc, from, to)
    end)
  end

  defp dependency_chain(sim, depth) do
    Enum.reduce(1..depth, sim, fn i, acc ->
      {acc, _} = Sim.command(acc, "root", :set_title, ["t#{i}"])
      acc
    end)
  end
end
