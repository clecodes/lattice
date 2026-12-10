# Checks a prepared demo fixture (row 763, Part C). Read-only: it writes nothing and never prints a
# seed or a key; failures name the file or the check.
#
# Usage:
#   mix run --no-compile scripts/demo_fixture_check.exs [--dir <path>] [--require-exports]
#
# It prints `DEMO_FIXTURE_CHECK OK` and exits 0 only when every check below holds:
#   - the marker says the keys are random
#   - every log has one root, and it is the key in identities/root.seed
#   - every replica id is bound to that root
#   - the root is in no peer list, no relay list and no export, and is not a persona or a server
#   - the summary's participants and server keys match the identity files
#   - each export carries exactly its persona's identity file (--require-exports: all three exist)
#   - each persona key matches the grants the root issued in the logs: the steward was handed a role
#     in every log, the neighbor holds a grant in the four logs that grant it one, the observer
#     holds none; and each instance trusts exactly the three persona keys
#   - no op the root authored is quarantined (traffic from other keys is not judged)
#   - the endpoint summary holds no filesystem path
#
# Out of scope, like the prepare script's own guard: someone who can write the directory.

alias Lattice.{Authority, Log, Op}
alias Lattice.Authority.Delegation

defmodule DemoFixtureCheck do
  @marker ".prepared.json"
  @personas ["steward", "neighbor", "observer"]
  @carriers [
    "treehouse_space",
    "treehouse_thread",
    "township_matter",
    "toolshed_shed",
    "toolshed_tool"
  ]
  @logs [
    {"treehouse_space", Treehouse.Space},
    {"treehouse_thread", Treehouse.Thread},
    {"township_matter", Township.Matter},
    {"toolshed_shed", Toolshed.Shed},
    {"toolshed_tool", Toolshed.Tool}
  ]
  # The logs in which the seeded neighbor holds a grant (it is a Space member, not a delegate).
  @neighbor_granted ["treehouse_thread", "township_matter", "toolshed_shed", "toolshed_tool"]
  @key_fields ["pubkey", "peer_pubkey", "expectedPeerPubkey"]

  def run(argv) do
    {opts, _rest, invalid} =
      OptionParser.parse(argv, strict: [dir: :string, require_exports: :boolean])

    if invalid != [], do: fail_now("invalid arguments: #{inspect(Keyword.keys(invalid))}")

    dir =
      Path.expand(
        Keyword.get(opts, :dir, System.get_env("DEMO_ECOSYSTEM_DIR") || "output/demo_ecosystem")
      )

    # Load what the relay loads before any log is restored, so a log it wrote can be read here.
    for {_name, mod} <- @logs, do: Code.ensure_loaded!(mod)
    _ = Application.load(:lattice_core)

    case Application.spec(:lattice_core, :modules) do
      [_ | _] = mods -> Enum.each(mods, &Code.ensure_loaded!/1)
      _none -> fail_now("the lattice_core module list is not available; nothing was checked.")
    end

    failures = check(dir, Keyword.get(opts, :require_exports, false))

    if failures == [] do
      IO.puts("DEMO_FIXTURE_CHECK OK")
    else
      Enum.each(failures, &IO.puts(:stderr, "demo_fixture_check: FAIL " <> &1))
      System.halt(1)
    end
  end

  defp fail_now(message) do
    IO.puts(:stderr, "demo_fixture_check: " <> message)
    System.halt(1)
  end

  defp check(dir, require_exports?) do
    with {:ok, marker} <- read_json(Path.join(dir, @marker), "marker"),
         {:ok, summary} <- read_json(Path.join(dir, "demo-endpoints.json"), "endpoint summary"),
         {:ok, manifest} <- read_json(Path.join(dir, "manifest.json"), "manifest"),
         {:ok, logs} <- read_logs(dir),
         {:ok, ids} <- read_identities(dir) do
      roots = Map.new(logs, fn {name, {log, _mod}} -> {name, Authority.root(log)} end)
      root = ids["root"]

      List.flatten([
        check_marker(marker),
        check_roots(roots, root),
        check_bound(logs, root),
        check_peer_lists(manifest, summary, ids),
        check_summary(summary, ids, dir),
        check_exports(dir, ids, roots, require_exports?),
        check_grants(logs, ids),
        check_quarantine(logs, ids),
        check_trusted(manifest, ids)
      ])
    else
      {:error, message} -> [message]
    end
  end

  # --- inputs ---------------------------------------------------------------------------

  defp read_json(path, label) do
    with {:ok, text} <- File.read(path),
         {:ok, value} <- Jason.decode(text) do
      {:ok, value}
    else
      _ -> {:error, "#{label} #{Path.basename(path)} is missing or not JSON"}
    end
  end

  defp read_logs(dir) do
    Enum.reduce_while(@logs, {:ok, %{}}, fn {name, mod}, {:ok, acc} ->
      case Log.restore(Path.join([dir, "logs", "#{name}.log"])) do
        {:ok, log} -> {:cont, {:ok, Map.put(acc, name, {log, mod})}}
        _ -> {:halt, {:error, "log #{name}.log is missing or unreadable"}}
      end
    end)
  end

  # Public keys by identity file name, never the seeds.
  defp read_identities(dir) do
    names =
      ["root"] ++
        Enum.map(@personas, &"participant_#{&1}") ++ Enum.map(@carriers, &"carrier_#{&1}")

    Enum.reduce_while(names, {:ok, %{}}, fn name, {:ok, acc} ->
      case seed_pub(Path.join([dir, "identities", "#{name}.seed"])) do
        {:ok, pub} -> {:cont, {:ok, Map.put(acc, name, pub)}}
        :error -> {:halt, {:error, "identity file #{name}.seed is missing or not a 32-byte seed"}}
      end
    end)
  end

  defp seed_pub(path) do
    with {:ok, text} <- File.read(path),
         {:ok, seed} when byte_size(seed) == 32 <-
           text |> String.trim() |> Base.decode16(case: :mixed) do
      {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
      {:ok, pub}
    else
      _ -> :error
    end
  end

  # --- checks ---------------------------------------------------------------------------

  defp check_marker(%{"keys" => "random"}), do: []
  defp check_marker(_), do: ["the marker does not say the keys are random"]

  defp check_roots(roots, root) do
    for {name, pub} <- roots, pub != root, do: "log #{name} is not rooted at identities/root.seed"
  end

  defp check_bound(logs, root) do
    for {name, {log, _mod}} <- logs,
        not bound_to?(log.replica, root),
        do: "replica id of #{name} is not bound to the root"
  end

  defp bound_to?(replica, root) do
    case String.split(replica, "#root:") do
      [base, _tag] -> Authority.bind_replica(base, root) == replica
      _ -> false
    end
  end

  defp check_peer_lists(manifest, summary, ids) do
    root = ids["root"]
    instances = manifest["instances"] || []

    listed =
      for inst <- instances, peer <- inst["trusted_peers"] || [], do: peer["pubkey"]

    root_realms =
      for inst <- instances, realm <- inst["relay_realms"] || [], realm == "demo-root", do: realm

    summary_realms =
      for ep <- summary["endpoints"] || [],
          realm <- ep["relay_realms"] || [],
          realm == "demo-root",
          do: realm

    [
      if(Base.encode64(root) in listed, do: ["the root key is in a trusted peer list"], else: []),
      if(root_realms != [] or summary_realms != [],
        do: ["the root realm is in a relay list"],
        else: []
      ),
      for(
        {name, pub} <- ids,
        name != "root",
        pub == root,
        do: "identity #{name} is the root key"
      )
    ]
  end

  defp check_summary(summary, ids, dir) do
    participants = summary["participants"] || %{}

    persona_failures =
      for role <- @personas,
          participants[role]["pubkey"] != Base.encode64(ids["participant_#{role}"]),
          do: "summary participant #{role} does not match its identity file"

    root_failure =
      if participants["root"]["pubkey"] == Base.encode64(ids["root"]),
        do: [],
        else: ["summary participant root does not match identities/root.seed"]

    endpoints = summary["endpoints"] || []

    carrier_failures =
      for name <- @carriers,
          ep = Enum.find(endpoints, &(&1["name"] == name)),
          ep == nil or ep["peer_pubkey"] != Base.encode64(ids["carrier_#{name}"]),
          do: "summary server key of #{name} does not match its identity file"

    path_failures =
      for {kind, key, value} <- walk(summary),
          path_entry?(kind, key, value, dir),
          do: "the endpoint summary holds a path or a path field (#{key})"

    persona_failures ++ root_failure ++ carrier_failures ++ Enum.uniq(path_failures)
  end

  defp walk(value, key \\ nil)

  defp walk(map, _key) when is_map(map),
    do: Enum.flat_map(map, fn {k, v} -> [{:key, k, k} | walk(v, k)] end)

  defp walk(list, key) when is_list(list), do: Enum.flat_map(list, &walk(&1, key))
  defp walk(s, key) when is_binary(s), do: [{:string, key, s}]
  defp walk(_other, _key), do: []

  defp path_entry?(:key, key, _value, _dir), do: key in ["manifest_path", "seed_file"]

  defp path_entry?(:string, key, value, dir) do
    key not in @key_fields and
      (String.starts_with?(value, "/") or String.contains?(value, dir))
  end

  defp check_exports(dir, ids, roots, require_exports?) do
    exports_dir = Path.join(dir, "public_seeds")

    present =
      case File.ls(exports_dir) do
        {:ok, names} -> names |> Enum.filter(&String.ends_with?(&1, ".json")) |> Enum.sort()
        {:error, _} -> []
      end

    expected = @personas |> Enum.map(&"#{&1}.json") |> Enum.sort()
    root_pubs = Map.values(roots)

    List.flatten([
      if(require_exports? and present != expected,
        do: ["public_seeds does not hold exactly the three persona exports"],
        else: []
      ),
      if(present != [] and present -- expected != [],
        do: ["public_seeds holds an export that is not a persona"],
        else: []
      ),
      for role <- @personas, "#{role}.json" in present do
        export_failures(exports_dir, role, ids, root_pubs)
      end
    ])
  end

  defp export_failures(exports_dir, role, ids, root_pubs) do
    path = Path.join(exports_dir, "#{role}.json")

    with {:ok, doc} <- read_json(path, "export"),
         hex when is_binary(hex) <- doc["seedHex"],
         {:ok, seed} <- Base.decode16(hex, case: :mixed),
         {pub, _priv} <- :crypto.generate_key(:eddsa, :ed25519, seed) do
      [
        if(pub in root_pubs or pub == ids["root"],
          do: ["export #{role}.json holds the key of a replica root"],
          else: []
        ),
        if(pub != ids["participant_#{role}"],
          do: ["export #{role}.json is not its identity file's key"],
          else: []
        ),
        if(doc["role"] != role or doc["realm"] != "demo-#{role}",
          do: ["export #{role}.json names another role or realm"],
          else: []
        )
      ]
    else
      _ -> ["export #{role}.json is unreadable"]
    end
  end

  # Only what the root authored is judged: a fixture that has taken traffic (an admitted key's op, a
  # role the steward handed on) still checks out, because that traffic is not the seeded content.
  defp check_grants(logs, ids) do
    root = ids["root"]
    steward = ids["participant_steward"]
    neighbor = ids["participant_neighbor"]
    observer = ids["participant_observer"]

    for {name, {log, _mod}} <- logs do
      issued = root_delegations(log, root)
      audiences = MapSet.new(issued, & &1.delegation.audience)

      transferred =
        for %{kind: :transfer, delegation: d} <- issued, into: MapSet.new(), do: d.audience

      [
        if(steward in transferred, do: [], else: ["steward was handed no role in #{name}"]),
        if(name in @neighbor_granted and neighbor not in audiences,
          do: ["neighbor holds no root grant in #{name}"],
          else: []
        ),
        if(neighbor in transferred, do: ["neighbor was handed a role in #{name}"], else: []),
        if(observer in audiences, do: ["observer holds a root grant in #{name}"], else: [])
      ]
    end
  end

  # The seeded logs hold no root op that the judge refuses. Ops by anyone else are not judged here.
  defp check_quarantine(logs, ids) do
    root = ids["root"]

    for {name, {log, mod}} <- logs,
        quarantined = Authority.analyze(mod, log).quarantine,
        op <- Log.topo_ops(log),
        op.author == root and MapSet.member?(quarantined, op.id),
        do: "log #{name} holds a quarantined op authored by the root"
  end

  # The persona keys are also what the relay trusts: each instance lists exactly the three.
  defp check_trusted(manifest, ids) do
    expected =
      for role <- @personas,
          into: MapSet.new(),
          do: {"demo-#{role}", Base.encode64(ids["participant_#{role}"])}

    for inst <- manifest["instances"] || [],
        listed = MapSet.new(inst["trusted_peers"] || [], &{&1["realm"], &1["pubkey"]}),
        listed != expected,
        do: "trusted peers of #{inst["name"]} are not the three persona keys"
  end

  defp root_delegations(log, root) do
    log
    |> Log.topo_ops()
    |> Enum.filter(&(&1.kind == :authority and &1.author == root))
    |> Enum.flat_map(fn
      %Op{body: {:genesis, %Delegation{} = d, _}} -> [%{kind: :genesis, delegation: d}]
      %Op{body: {:grant, %Delegation{} = d}} -> [%{kind: :grant, delegation: d}]
      %Op{body: {:transfer, _role, %Delegation{} = d, _}} -> [%{kind: :transfer, delegation: d}]
      _ -> []
    end)
    |> Enum.filter(&(&1.delegation.issuer == root))
  end
end

DemoFixtureCheck.run(System.argv())
