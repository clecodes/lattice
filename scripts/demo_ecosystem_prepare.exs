# Prepares a unified local demo relay directory for the Lattice multi-app demo ecosystem:
#   - Treehouse (Space + Thread)
#   - Township (Matter)
#   - Toolshed (Shed + Tool)
#
# All five replicas are served by a single `LatticeCarrierServer` manifest (`manifest.json`),
# booted via `apps/lattice_carrier_server/priv/pilot_node.exs`.
#
# Usage:
#   mix run scripts/demo_ecosystem_prepare.exs [--dir <path>] [--reset] [--base-port <port>]
#       [--public-origin <url>] [--export-demo-seeds] [--derive-keys] [--reset-token <token>]
#
# Security / honesty note:
#   Demo-only fixture. Static route config; every seed is stored in a 0600 file under the output
#   directory. Keys are random per fixture. The root (the key that signs genesis in every log) and
#   the five carrier server keys are never published. Only the three non-root personas (steward,
#   neighbor, observer) are exported by --export-demo-seeds, and each acts through a grant or role
#   the root delegated. --derive-keys makes every key a hash of a public string (repeatable local
#   fixtures only); it refuses to combine with --export-demo-seeds or --public-origin.

alias Lattice.{Authority, Identity, Log, Op}
alias Lattice.Authority.Delegation
alias Toolshed.{Shed, Tool}
alias Township.Matter
alias Treehouse.{Invitation, Space}

defmodule DemoEcosystemPrepare do
  @default_dir "output/demo_ecosystem"
  @default_base_port 4200
  @marker ".prepared.json"
  @fixture_entries ["manifest.json", "demo-endpoints.json", "identities", "logs"]
  # Everything else a prepare writes into the directory. --reset deletes a directory only when every
  # entry is one of these or a fixture entry, so a partly written fixture resets and a directory
  # holding anything else does not.
  @fixture_extra_entries ["public_seeds", "manifest.json.tmp", "demo-endpoints.json.tmp"]
  # The relay's own entry: it keeps the demo slots in a directory inside the fixture. Without it a
  # fixture with slots and no marker (the old image's volume) could not reset. Only a directory
  # of this name counts.
  @relay_entry "slots"
  @fixture_entry_patterns [
    ~r/\Atreehouse-routes-[A-Za-z0-9_-]+\.json\z/,
    ~r/\Atownship-pairing-[A-Za-z0-9_-]+\.json\z/
  ]
  @log_names [
    {"treehouse_space", Treehouse.Space},
    {"treehouse_thread", Treehouse.Thread},
    {"township_matter", Township.Matter},
    {"toolshed_shed", Toolshed.Shed},
    {"toolshed_tool", Toolshed.Tool}
  ]
  @personas ["steward", "neighbor", "observer"]
  # Every identity file the fixture holds, with its realm. --derive-keys hashes this pair, so the
  # same table lets a publication recognize a derived key on disk.
  @identity_realms %{
    "root" => "demo-root",
    "participant_steward" => "demo-steward",
    "participant_neighbor" => "demo-neighbor",
    "participant_observer" => "demo-observer",
    "carrier_treehouse_space" => "relay-treehouse-space",
    "carrier_treehouse_thread" => "relay-treehouse-thread",
    "carrier_township_matter" => "relay-township-matter",
    "carrier_toolshed_shed" => "relay-toolshed-shed",
    "carrier_toolshed_tool" => "relay-toolshed-tool"
  }
  # Derivations an older script used, so a seed carried over from an old fixture is recognized too.
  @retired_identity_realms %{"participant_founder" => "demo-founder"}
  @derivation_versions ["v1", "v2"]

  def run(argv) do
    opts = parse_args(argv)
    dir = Path.expand(opts.dir)

    # The judge decodes product terms by their modules, so load them before any log is restored.
    for {_name, mod} <- @log_names, do: Code.ensure_loaded!(mod)

    # A log is restored with atom creation off. The relay loads every lattice_core module before it
    # restores one, so a log it wrote may name an atom from any of them: load the same set here, or
    # a publication refresh could refuse a log the relay itself reads.
    _ = Application.load(:lattice_core)

    case Application.spec(:lattice_core, :modules) do
      [_ | _] = mods -> Enum.each(mods, &Code.ensure_loaded!/1)
      _none -> abort("the lattice_core module list is not available; no log was read.")
    end

    # Refused before anything is deleted or written.
    refuse_derived_publication!(opts)

    # One prepare per directory at a time: a second one would read seeds the other is still writing.
    refuse_symlink!(dir)
    lock_dir!(dir)

    try do
      prepare_locked(opts, dir)
    after
      unlock_dir(dir)
    end
  end

  defp lock_path(dir), do: String.trim_trailing(dir, "/") <> ".prepare.lock"

  # The lock sits beside the directory, so two names for one directory would take two locks.
  defp refuse_symlink!(dir) do
    # A fixture directory named like a lock would share its path with another directory's lock.
    if String.ends_with?(dir, ".prepare.lock") do
      abort("#{dir} is named like a prepare lock; use another --dir. Nothing was written.")
    end

    case File.lstat(dir) do
      {:ok, %File.Stat{type: :symlink}} ->
        abort("#{dir} is a symbolic link; pass the directory it points to. Nothing was written.")

      _ ->
        :ok
    end
  end

  # The lock is a directory beside the fixture (not inside it: --reset deletes the fixture), and
  # making it is one atomic step. A lock that exists is never judged or removed here, whatever it
  # records: nothing releases it when its holder dies, and every way of guessing that the holder is
  # gone lets two prepares overlap. Whoever knows no prepare is running removes a leftover lock (the
  # container entrypoint at boot, or a person). The lock keeps prepares apart; it is not what keeps
  # derived keys from being published (see refuse_derived_keys_on_disk!).
  defp lock_dir!(dir) do
    lock = lock_path(dir)
    File.mkdir_p!(Path.dirname(lock))

    case File.mkdir(lock) do
      :ok ->
        Process.put(:locked_dir, dir)
        File.write(Path.join(lock, "pid"), System.pid())
        :ok

      {:error, :eexist} ->
        abort(
          "another prepare holds #{dir} (lock #{lock}). Wait for it. If no prepare is running, " <>
            "remove that lock directory and run again. Nothing was written."
        )

      {:error, reason} ->
        abort("cannot make the prepare lock #{lock} (#{reason}). Nothing was written.")
    end
  end

  defp unlock_dir(dir), do: File.rm_rf(lock_path(dir))

  defp prepare_locked(opts, dir) do
    if (opts.reset or reset_token_requires_reset?(dir, opts.reset_token)) and File.exists?(dir) do
      reset!(dir)
    end

    case prepared_marker(dir) do
      {:ok, prepared_port, marker} when opts.base_port in [nil, prepared_port] ->
        require_current_personas!(dir)
        require_random_keys!(dir, marker, opts)
        IO.puts("Demo ecosystem already prepared at #{dir} (pass --reset to regenerate).")
        refresh_publication(dir, prepared_port, opts.public_origin, opts.export_demo_seeds)

      {:ok, prepared_port, _marker} ->
        Mix.raise(
          "#{dir} is prepared for base port #{prepared_port}, not #{opts.base_port}. " <>
            "Pass --reset with --base-port #{opts.base_port} to regenerate it " <>
            "(this discards the demo logs), or use another --dir."
        )

      :incomplete ->
        Mix.raise(
          "#{dir} holds demo fixture files but no completion marker: an earlier prepare " <>
            "did not finish, or it predates the marker. Pass --reset to regenerate it."
        )

      :absent ->
        prepare_fresh(
          dir,
          opts.base_port || @default_base_port,
          opts.public_origin,
          opts.export_demo_seeds,
          if(opts.derive_keys, do: :derived, else: :random),
          opts.reset_token
        )

        # This process wrote random keys. A derived key here means another prepare wrote into the
        # directory despite the lock, so the fixture is not marked whole.
        if publication_requested?(opts) do
          refuse_derived_keys_on_disk!(dir, fn ->
            File.rm(Path.join(dir, @marker))
            File.rm_rf(Path.join(dir, "public_seeds"))
          end)
        end

        :ok
    end
  end

  # A local abort: it works under plain `elixir`, where Mix may not be loaded.
  defp abort(message) do
    IO.puts(:stderr, "demo_ecosystem_prepare: " <> message)
    if dir = Process.get(:locked_dir), do: unlock_dir(dir)
    System.halt(1)
  end

  defp publication_requested?(opts) do
    opts.export_demo_seeds or System.get_env("DEMO_EXPORT_SEEDS") == "1" or
      opts.public_origin not in [nil, ""] or
      System.get_env("DEMO_PUBLIC_ORIGIN") not in [nil, ""]
  end

  # Derived keys are public arithmetic: they can never sit behind a published seed or a public host.
  defp refuse_derived_publication!(%{derive_keys: true} = opts) do
    if publication_requested?(opts) do
      abort(
        "--derive-keys makes every key computable from public constants, so it cannot be " <>
          "combined with --export-demo-seeds, DEMO_EXPORT_SEEDS=1, --public-origin or " <>
          "DEMO_PUBLIC_ORIGIN. Nothing was written."
      )
    end

    :ok
  end

  defp refuse_derived_publication!(_opts), do: :ok

  # A fixture from before the steward persona has a marker but not the identities the launchers and
  # the starter now ask for; it would start and then answer every seed request with a 404.
  defp require_current_personas!(dir) do
    missing =
      Enum.reject(
        @personas,
        &File.exists?(Path.join([dir, "identities", "participant_#{&1}.seed"]))
      )

    if missing != [] do
      abort(
        "the fixture in #{dir} has no #{Enum.join(missing, ", ")} identity: it predates the " <>
          "current personas. Pass --reset to regenerate it (this discards the demo logs). " <>
          "Nothing was written."
      )
    end

    :ok
  end

  # An existing fixture serves a public origin or exports seeds only when its marker says its keys
  # were random (a derived fixture, an old marker and an adopted volume all lack that) and no key on
  # disk is a derived one. The second check does not trust the marker.
  defp require_random_keys!(dir, marker, opts) do
    if publication_requested?(opts) do
      if marker["keys"] != "random" do
        abort(
          "the prepared fixture was not generated with random keys, so it cannot export seeds " <>
            "or serve a public origin. Pass --reset to regenerate it. Nothing was written."
        )
      end

      refuse_derived_keys_on_disk!(dir, fn -> :ok end)
    end

    :ok
  end

  # A derived key is public arithmetic over the identity tables, so every one is recomputed (for
  # each name and each derivation this script has used) and each seed file is compared with the whole
  # set: a derived seed is refused under any file name. A seed file this script does not write
  # cannot be vouched for and is refused too. This catches mistakes (a mislabelled marker, a copied
  # file, an old volume), not someone who can write the directory. Only file names are reported.
  defp refuse_derived_keys_on_disk!(dir, before_abort) do
    identities = Path.join(dir, "identities")

    files =
      case File.ls(identities) do
        {:ok, names} -> names |> Enum.filter(&String.ends_with?(&1, ".seed")) |> Enum.sort()
        {:error, _} -> []
      end

    derived = all_derived_seeds()

    refused =
      Enum.filter(files, fn file ->
        seed = File.read!(Path.join(identities, file)) |> String.trim() |> String.downcase()

        not Map.has_key?(@identity_realms, String.replace_suffix(file, ".seed", "")) or
          MapSet.member?(derived, seed)
      end)

    if refused != [] or files == [] do
      before_abort.()

      abort(
        "the fixture in #{dir} cannot export seeds or serve a public origin: " <>
          if(files == [],
            do: "it holds no identity files.",
            else:
              "these identity files hold a key derived from public constants, or are not " <>
                "ones this script writes: #{Enum.join(refused, ", ")}."
          ) <> " Pass --reset to regenerate it."
      )
    end

    :ok
  end

  defp all_derived_seeds do
    for {name, realm} <- Map.merge(@identity_realms, @retired_identity_realms),
        version <- @derivation_versions,
        into: MapSet.new() do
      Base.encode16(derived_seed(version, name, realm), case: :lower)
    end
  end

  defp derived_seed(version \\ "v2", filename, realm),
    do: :crypto.hash(:sha256, "lattice-demo-ecosystem:#{version}:#{filename}:#{realm}")

  # A token resets the fixture once: when the marker already records it the run is an ordinary one.
  # A fixture with no readable marker, or one that records another token (or none), is regenerated.
  # The reset is not recorded until the new fixture's marker is written, last, so a crash in between
  # leaves no marker and the next boot repeats or finishes the reset (see reset!/1).
  defp reset_token_requires_reset?(_dir, nil), do: false

  defp reset_token_requires_reset?(dir, token) do
    case prepared_marker(dir) do
      {:ok, _port, %{"reset_token" => ^token}} -> false
      _ -> true
    end
  end

  # --reset deletes recursively, so it only ever deletes a directory this script recognizes as its
  # own: an empty one, one holding the completion marker (a completed fixture, which the relay may
  # have added to, with `slots/`), or one whose every entry is a file or directory a prepare writes
  # (a partly generated fixture). A mistaken --dir (the checkout, a home directory) and
  # a directory holding an unknown entry are refused untouched.
  defp reset!(dir) do
    entries = if File.dir?(dir), do: File.ls!(dir), else: :not_a_directory

    cond do
      entries == :not_a_directory ->
        Mix.raise("#{dir} exists and is not a directory; --reset will not delete it.")

      @marker in entries or Enum.all?(entries, &fixture_entry?(dir, &1)) ->
        discard!(dir)

      true ->
        Mix.raise(
          "#{dir} does not look like a demo fixture directory (no #{@marker} and not the " <>
            "fixture's own files); --reset will not delete it. Remove it yourself or use another --dir."
        )
    end
  end

  # The directory leaves its path in one step, into this prepare's own lock directory, and is
  # deleted there. A reset cut short therefore leaves either the fixture as it was or no fixture:
  # never a half-deleted one that has lost its marker and that the next run must recognize again.
  # What is left of the discarded copy goes with the lock (unlock_dir/1, or the entrypoint at boot).
  # The lock directory is this run's own (lock_dir!/1 made it, and fails when it exists), so it
  # holds no earlier discarded copy.
  #
  # Where the directory cannot be moved (a mount point), it is emptied in place, in an order a
  # later run can finish: the marker is first overwritten with one that says no fixture is whole
  # (prepared_marker/1 does not read it as complete, reset!/1 still sees a marker) and is removed
  # last, after everything else. The directory itself stays: a mount point cannot be removed, and
  # an empty directory is where a fresh prepare starts.
  defp discard!(dir) do
    discarded = Path.join(lock_path(dir), "discarded")

    case File.rename(dir, discarded) do
      :ok ->
        File.rm_rf!(discarded)

      {:error, _reason} ->
        marker = Path.join(dir, @marker)
        File.write!(marker, ~s({"resetting":true}\n))
        for entry <- File.ls!(dir), entry != @marker, do: File.rm_rf!(Path.join(dir, entry))
        File.rm!(marker)
    end
  end

  defp fixture_entry?(dir, name) do
    name == @marker or name in @fixture_entries or name in @fixture_extra_entries or
      (name == @relay_entry and File.dir?(Path.join(dir, name))) or
      Enum.any?(@fixture_entry_patterns, &Regex.match?(&1, name))
  end

  # The marker is written last, after every output, so its presence means the fixture is whole.
  # It records the base port because the relay manifest and every route file embed it.
  defp prepared_marker(dir) do
    with {:ok, json} <- File.read(Path.join(dir, @marker)),
         {:ok, %{"base_port" => port} = marker} when is_integer(port) <- Jason.decode(json) do
      {:ok, port, marker}
    else
      _ ->
        # A marker that is there but does not say the fixture is whole (a reset cut short writes
        # one, see discard!/1) is an unfinished fixture too, whatever else is left beside it.
        if Enum.any?([@marker | @fixture_entries], &File.exists?(Path.join(dir, &1))),
          do: :incomplete,
          else: :absent
    end
  end

  defp parse_args(argv) do
    {parsed, _rest, invalid} =
      OptionParser.parse(argv,
        strict: [
          dir: :string,
          reset: :boolean,
          base_port: :integer,
          public_origin: :string,
          export_demo_seeds: :boolean,
          derive_keys: :boolean,
          reset_token: :string
        ]
      )

    if invalid != [] do
      Mix.raise("invalid arguments: #{inspect(invalid)}")
    end

    %{
      dir: Keyword.get(parsed, :dir, System.get_env("DEMO_ECOSYSTEM_DIR") || @default_dir),
      reset: Keyword.get(parsed, :reset, false),
      base_port: Keyword.get(parsed, :base_port),
      public_origin: Keyword.get(parsed, :public_origin, System.get_env("DEMO_PUBLIC_ORIGIN")),
      export_demo_seeds:
        Keyword.get(parsed, :export_demo_seeds, System.get_env("DEMO_EXPORT_SEEDS") == "1"),
      derive_keys: Keyword.get(parsed, :derive_keys, false),
      reset_token: Keyword.get(parsed, :reset_token) |> blank_to_nil()
    }
  end

  defp blank_to_nil(value) when value in [nil, ""], do: nil
  defp blank_to_nil(value), do: value

  defp prepare_fresh(dir, base_port, public_origin, export_demo_seeds, keys, reset_token) do
    identities_dir = Path.join(dir, "identities")
    logs_dir = Path.join(dir, "logs")

    File.mkdir_p!(identities_dir)
    File.mkdir_p!(logs_dir)
    File.chmod!(dir, 0o700)
    File.chmod!(identities_dir, 0o700)
    File.chmod!(logs_dir, 0o700)

    # 1. Identities (stored in 0600 seed files). The root signs genesis in every log and is never
    #    published; the three personas are the only keys a seed export may carry.
    root = write_identity(identities_dir, "root", "demo-root", keys)
    steward = write_identity(identities_dir, "participant_steward", "demo-steward", keys)
    neighbor = write_identity(identities_dir, "participant_neighbor", "demo-neighbor", keys)
    observer = write_identity(identities_dir, "participant_observer", "demo-observer", keys)

    trusted_peers = [
      %{"realm" => steward.realm_id, "pubkey" => Base.encode64(steward.pub)},
      %{"realm" => neighbor.realm_id, "pubkey" => Base.encode64(neighbor.pub)},
      %{"realm" => observer.realm_id, "pubkey" => Base.encode64(observer.pub)}
    ]

    relay_realms = [steward.realm_id, neighbor.realm_id]

    # 2. Build initial signed logs for all three products. The root authors them and hands each
    #    role to the steward as the last op of that log.
    {space_log, thread_log} = build_treehouse_logs(root, steward, neighbor)
    matter_log = build_township_log(root, steward, neighbor)
    {shed_log, tool_log} = build_toolshed_logs(root, steward, neighbor)

    specs = [
      %{
        name: "treehouse_space",
        product: "Treehouse.Space",
        realm: "relay-treehouse-space",
        port: base_port + 1,
        log: space_log,
        state_reporter: nil
      },
      %{
        name: "treehouse_thread",
        product: "Treehouse.Thread",
        realm: "relay-treehouse-thread",
        port: base_port + 2,
        log: thread_log,
        state_reporter: nil
      },
      %{
        name: "township_matter",
        product: "Township.Matter",
        realm: "relay-township-matter",
        port: base_port + 3,
        log: matter_log,
        state_reporter: "township"
      },
      %{
        name: "toolshed_shed",
        product: "Toolshed.Shed",
        realm: "relay-toolshed-shed",
        port: base_port + 4,
        log: shed_log,
        state_reporter: nil
      },
      %{
        name: "toolshed_tool",
        product: "Toolshed.Tool",
        realm: "relay-toolshed-tool",
        port: base_port + 5,
        log: tool_log,
        state_reporter: nil
      }
    ]

    instances_with_meta =
      Enum.map(specs, fn spec ->
        carrier_id = write_identity(identities_dir, "carrier_#{spec.name}", spec.realm, keys)
        log_path = Path.join(logs_dir, "#{spec.name}.log")
        :ok = Log.dump(spec.log, log_path)
        File.chmod!(log_path, 0o600)

        manifest_entry =
          %{
            "name" => spec.name,
            "realm" => spec.realm,
            "identity_file" => "identities/carrier_#{spec.name}.seed",
            "log_file" => "logs/#{spec.name}.log",
            "listener" => %{"ip" => "127.0.0.1", "port" => spec.port},
            "trusted_peers" => trusted_peers,
            "relay_realms" => relay_realms
          }
          |> maybe_put_reporter(spec.state_reporter)

        ws_url = public_ws_url(public_origin, spec.name, spec.port)

        endpoint_entry = %{
          "name" => spec.name,
          "product" => spec.product,
          "replica" => spec.log.replica,
          "ws_url" => ws_url,
          "peer_realm" => spec.realm,
          "peer_pubkey" => Base.encode64(carrier_id.pub),
          "relay_realms" => relay_realms,
          "initial_ops" => MapSet.size(Log.op_ids(spec.log))
        }

        {manifest_entry, endpoint_entry}
      end)

    manifest = %{
      "version" => 1,
      "health" => %{"ip" => "127.0.0.1", "port" => base_port},
      "instances" => Enum.map(instances_with_meta, &elem(&1, 0))
    }

    manifest_path = Path.join(dir, "manifest.json")
    File.write!(manifest_path, Jason.encode!(manifest, pretty: true) <> "\n")
    File.chmod!(manifest_path, 0o600)

    endpoints = Enum.map(instances_with_meta, &elem(&1, 1))

    endpoints_path =
      write_publication!(
        dir,
        base_port,
        {steward, neighbor, observer},
        %{"realm" => root.realm_id, "pubkey" => Base.encode64(root.pub)},
        endpoints,
        export_demo_seeds
      )

    marker = %{
      "base_port" => base_port,
      "keys" => if(keys == :derived, do: "derived", else: "random"),
      "reset_token" => reset_token
    }

    File.write!(Path.join(dir, @marker), Jason.encode!(marker) <> "\n")

    IO.puts("Prepared unified demo ecosystem in #{dir}")
    IO.puts("  manifest:  #{manifest_path}")
    IO.puts("  endpoints: #{endpoints_path}")
    :ok
  end

  # A completion marker keeps the identities, logs and manifest, but a fixture prepared without
  # --public-origin or --export-demo-seeds (or adopted from before the marker) still lacks them.
  # Rewrite the publication files from the retained endpoints and identities when a requested option
  # is missing from them. The logs, identities, manifest and marker are never touched, and nothing is
  # written when the files already match, so a repeated boot leaves the fixture byte-identical.
  defp refresh_publication(dir, base_port, public_origin, export_demo_seeds) do
    summary = dir |> Path.join("demo-endpoints.json") |> File.read!() |> Jason.decode!()
    manifest = dir |> Path.join("manifest.json") |> File.read!() |> Jason.decode!()
    ports = Map.new(manifest["instances"], &{&1["name"], &1["listener"]["port"]})

    endpoints =
      Enum.map(summary["endpoints"], fn ep ->
        if public_origin in [nil, ""],
          do: ep,
          else: Map.put(ep, "ws_url", public_ws_url(public_origin, ep["name"], ports[ep["name"]]))
      end)

    # Missing, unreadable, or carrying a seed other than the one its identity file holds.
    missing_seeds? = export_demo_seeds and not Enum.all?(@personas, &export_current?(dir, &1))

    if endpoints != summary["endpoints"] or missing_seeds? do
      identities_dir = Path.join(dir, "identities")

      personas =
        {read_identity(identities_dir, "participant_steward", "demo-steward"),
         read_identity(identities_dir, "participant_neighbor", "demo-neighbor"),
         read_identity(identities_dir, "participant_observer", "demo-observer")}

      write_publication!(
        dir,
        base_port,
        personas,
        summary["participants"]["root"],
        endpoints,
        export_demo_seeds
      )

      IO.puts("Refreshed the endpoint and seed files in #{dir}; logs and identities kept.")
    end

    :ok
  end

  # Everything the fixture publishes: the endpoint summary, the route and pairing files, and the
  # optional public seed exports. Returns the endpoint summary path.
  defp write_publication!(
         dir,
         base_port,
         {steward, neighbor, observer},
         root_entry,
         endpoints,
         export_demo_seeds
       ) do
    identities_dir = Path.join(dir, "identities")

    if export_demo_seeds, do: refuse_exported_root!(dir, [steward, neighbor, observer])

    treehouse_routes =
      endpoints
      |> Enum.filter(&(&1["product"] in ["Treehouse.Space", "Treehouse.Thread"]))
      |> Enum.map(fn ep ->
        %{
          "replica" => ep["replica"],
          "url" => ep["ws_url"],
          "expectedPeerRealm" => ep["peer_realm"],
          "expectedPeerPubkey" => ep["peer_pubkey"]
        }
      end)

    summary = %{
      "mode" => "assisted_local_demo",
      "notice" =>
        "Local plaintext loopback demo relay with static routes. No catalog replacement trust, no E2EE.",
      "health" => %{
        "livez" => "http://127.0.0.1:#{base_port}/livez",
        "readyz" => "http://127.0.0.1:#{base_port}/readyz"
      },
      "participants" => %{
        "steward" => persona_entry(steward),
        "neighbor" => persona_entry(neighbor),
        "observer" => persona_entry(observer),
        "root" => root_entry
      },
      "endpoints" => endpoints,
      "treehouse_routes" => treehouse_routes
    }

    # Ready-to-paste static route configs for Treehouse EnrollmentPanel (parseRouteList shape)
    for role <- [steward, neighbor] do
      route_config = %{
        "localRealm" => role.realm_id,
        "routes" => treehouse_routes
      }

      path =
        Path.join(dir, "treehouse-routes-#{String.trim_leading(role.realm_id, "demo-")}.json")

      File.write!(path, Jason.encode!(route_config, pretty: true) <> "\n")
      File.chmod!(path, 0o644)
    end

    # Ready-to-import Township Tauri pairing configs (relay submission mode)
    township_ep = Enum.find(endpoints, &(&1["name"] == "township_matter"))

    for role <- [steward, neighbor] do
      pairing = %{
        "url" => township_ep["ws_url"],
        "localRealm" => role.realm_id,
        "expectedPeerRealm" => township_ep["peer_realm"],
        "expectedPeerPubkey" => township_ep["peer_pubkey"],
        "replica" => township_ep["replica"],
        "submission" => "relay"
      }

      handoff = "township-pairing:v1:" <> Base.encode64(Jason.encode!(pairing))
      suffix = String.trim_leading(role.realm_id, "demo-")
      path = Path.join(dir, "township-pairing-#{suffix}.json")

      File.write!(
        path,
        Jason.encode!(Map.put(pairing, "handoff", handoff), pretty: true) <> "\n"
      )

      File.chmod!(path, 0o644)
    end

    if export_demo_seeds do
      public_seeds_dir = Path.join(dir, "public_seeds")
      File.mkdir_p!(public_seeds_dir)
      File.chmod!(public_seeds_dir, 0o755)

      for {role_name, id} <- [
            {"steward", steward},
            {"neighbor", neighbor},
            {"observer", observer}
          ] do
        seed_hex =
          Path.join(identities_dir, "participant_#{role_name}.seed")
          |> File.read!()
          |> String.trim()

        payload = %{
          "role" => role_name,
          "realm" => id.realm_id,
          "seedHex" => seed_hex,
          "notice" => "Public WSS demo testbed seed only — never use for private data."
        }

        # Replaced by rename, never written in place, so a reader never sees a half-written export.
        out_path = Path.join(public_seeds_dir, "#{role_name}.json")
        tmp_seed_path = out_path <> ".tmp"
        File.write!(tmp_seed_path, Jason.encode!(payload, pretty: true) <> "\n", [:sync])
        File.chmod!(tmp_seed_path, 0o644)
        File.rename!(tmp_seed_path, out_path)
      end
    end

    # Written last: refresh_publication/4 judges staleness from this file, so an interrupted
    # rewrite is retried on the next run. It is replaced by rename, never truncated in place: the
    # next boot decodes it, so a half-written summary would stop every later boot.
    endpoints_path = Path.join(dir, "demo-endpoints.json")
    tmp_path = endpoints_path <> ".tmp"
    File.write!(tmp_path, Jason.encode!(summary, pretty: true) <> "\n", [:sync])
    File.chmod!(tmp_path, 0o644)
    File.rename!(tmp_path, endpoints_path)
    endpoints_path
  end

  defp persona_entry(id), do: %{"realm" => id.realm_id, "pubkey" => Base.encode64(id.pub)}

  # No exported seed may be the root of any replica: a published root key is the whole fixture.
  defp refuse_exported_root!(dir, personas) do
    roots =
      for {name, _mod} <- @log_names do
        {:ok, log} = Log.restore(Path.join([dir, "logs", "#{name}.log"]))
        Authority.root(log)
      end

    if Enum.any?(personas, &(&1.pub in roots)) do
      abort("a persona key is the root of a demo replica; its seed will not be exported.")
    end

    :ok
  end

  defp public_ws_url(nil, _name, port), do: "ws://127.0.0.1:#{port}/carrier"
  defp public_ws_url("", _name, port), do: "ws://127.0.0.1:#{port}/carrier"

  defp public_ws_url(origin, name, _port) do
    trimmed = String.trim_trailing(origin, "/")

    ws_origin =
      cond do
        String.starts_with?(trimmed, "https://") ->
          "wss://" <> String.trim_leading(trimmed, "https://")

        String.starts_with?(trimmed, "http://") ->
          "ws://" <> String.trim_leading(trimmed, "http://")

        true ->
          trimmed
      end

    "#{ws_origin}/ws/#{name}"
  end

  defp export_current?(dir, role) do
    with {:ok, json} <- File.read(Path.join([dir, "public_seeds", "#{role}.json"])),
         {:ok, %{"seedHex" => exported}} <- Jason.decode(json),
         {:ok, seed} <- File.read(Path.join([dir, "identities", "participant_#{role}.seed"])) do
      exported == String.trim(seed)
    else
      _ -> false
    end
  end

  defp maybe_put_reporter(map, nil), do: map
  defp maybe_put_reporter(map, reporter), do: Map.put(map, "state_reporter", reporter)

  defp write_identity(dir, filename, realm, keys) do
    # The publication check recomputes derived keys from this table, so it must list every identity.
    ^realm = Map.fetch!(@identity_realms, filename)

    seed =
      case keys do
        :derived -> derived_seed(filename, realm)
        :random -> :crypto.strong_rand_bytes(32)
      end

    path = Path.join(dir, "#{filename}.seed")
    File.write!(path, Base.encode16(seed, case: :lower) <> "\n")
    File.chmod!(path, 0o600)
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    %Identity{realm_id: realm, pub: pub, priv: priv}
  end

  defp read_identity(dir, filename, realm) do
    seed =
      dir
      |> Path.join("#{filename}.seed")
      |> File.read!()
      |> String.trim()
      |> Base.decode16!(case: :lower)

    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    %Identity{realm_id: realm, pub: pub, priv: priv}
  end

  defp canonical_nonce(label) do
    :crypto.hash(:sha256, "lattice-demo-ecosystem:nonce:v1:#{label}")
    |> Base.url_encode64(padding: false)
  end

  defp build_treehouse_logs(root, steward, neighbor) do
    space_nonce = canonical_nonce("treehouse-space")

    # The creation binds the Space id to the root's key.
    {:ok, creation} =
      Space.prepare_bounded_creation(
        root,
        "replica:treehouse:space:#{space_nonce}",
        "Canopy Demo Space"
      )

    space =
      Enum.reduce(creation.pending, Log.new(creation.replica), fn op, acc ->
        Log.append!(acc, op)
      end)

    [space_genesis | _] = creation.pending
    {:genesis, space_cap, _} = space_genesis.body

    thread_nonce = canonical_nonce("treehouse-thread")

    thread_replica =
      Authority.bind_replica("replica:treehouse:thread:#{thread_nonce}", root.pub)

    thread_cap =
      Lattice.Authority.Delegation.genesis(root, thread_replica,
        ops: [:create_thread, :post, :author_edit, :author_tombstone, :archive_thread],
        roles: [:moderator]
      )

    thread_genesis = Op.new(root, thread_replica, [], :authority, {:genesis, thread_cap, %{}})
    thread = Log.append!(Log.new(thread_replica), thread_genesis)

    create_thread =
      Op.new(
        root,
        thread_replica,
        Log.frontier(thread),
        :command,
        {:create_thread, ["General"]},
        cap: thread_cap.id
      )

    thread = Log.append!(thread, create_thread)

    member_grant =
      attenuate(root, thread_cap, neighbor.pub, ops: [:post, :author_edit, :author_tombstone])

    grant_op =
      Op.new(root, thread_replica, Log.frontier(thread), :authority, {:grant, member_grant})

    thread = Log.append!(thread, grant_op)

    welcome =
      Op.new(
        root,
        thread_replica,
        Log.frontier(thread),
        :command,
        {:post, ["Welcome to the unified Lattice demo relay!"]},
        cap: thread_cap.id
      )

    thread = Log.append!(thread, welcome)

    # Hand the moderator role on last: the root can no longer author role-gated ops after this.
    thread =
      transfer_role(thread, root, thread_cap, steward, :moderator,
        ops: [:post, :author_edit, :author_tombstone, :archive_thread]
      )

    ref_op =
      Op.new(
        root,
        space.replica,
        Log.frontier(space),
        :command,
        {:create_thread, [thread_replica, "General"]},
        cap: space_cap.id
      )

    space = Log.append!(space, ref_op)

    invite_op =
      Op.new(
        root,
        space.replica,
        Log.frontier(space),
        :command,
        {:issue_invitation, [Base.encode64(neighbor.pub), [thread_replica]]},
        cap: space_cap.id
      )

    space = Log.append!(space, invite_op)
    acceptance = Invitation.accept(neighbor, space.replica, invite_op)

    admit_op =
      Op.new(
        root,
        space.replica,
        Log.frontier(space),
        :command,
        {:admit_member, [invite_op.id, Base.encode64(neighbor.pub), "member", acceptance]},
        cap: space_cap.id
      )

    space = Log.append!(space, admit_op)

    # The steward is a member like the neighbor, then holds admin and moderator by transfer.
    steward_invite =
      Op.new(
        root,
        space.replica,
        Log.frontier(space),
        :command,
        {:issue_invitation, [Base.encode64(steward.pub), [thread_replica]]},
        cap: space_cap.id
      )

    space = Log.append!(space, steward_invite)
    steward_acceptance = Invitation.accept(steward, space.replica, steward_invite)

    space =
      append_op(
        space,
        root,
        :command,
        {:admit_member,
         [steward_invite.id, Base.encode64(steward.pub), "member", steward_acceptance]},
        space_cap.id
      )

    space =
      space
      |> transfer_role(root, space_cap, steward, :admin,
        ops: [
          :create_thread,
          :issue_invitation,
          :revoke_invitation,
          :admit_member,
          :remove_member
        ]
      )
      |> transfer_role(root, space_cap, steward, :moderator, ops: [])

    {space, thread}
  end

  defp build_township_log(root, steward, neighbor) do
    replica = Authority.bind_replica("replica:township:demo:bridge-repair", root.pub)

    root_cap =
      Delegation.genesis(root, replica,
        ops: [
          :set_title,
          :set_summary,
          :post,
          :admit,
          :remove_member,
          :close_matter,
          :reopen_matter
        ],
        roles: [:clerk]
      )

    genesis = Op.new(root, replica, [], :authority, {:genesis, root_cap, %{}})
    log = Log.append!(Log.new(replica), genesis)

    resident_grant =
      attenuate(root, root_cap, neighbor.pub, ops: [:post])

    log =
      log
      |> append_op(
        root,
        :command,
        {:set_title, ["Maple Creek Footbridge Repair"]},
        root_cap.id
      )
      |> append_op(
        root,
        :command,
        {:set_summary, ["Community deliberation on timber vs. steel deck options."]},
        root_cap.id
      )
      |> append_op(root, :command, {:admit, [steward.realm_id]}, root_cap.id)
      |> append_op(root, :command, {:admit, [neighbor.realm_id]}, root_cap.id)
      |> then(fn l ->
        Log.append!(
          l,
          Op.new(root, replica, Log.frontier(l), :authority, {:grant, resident_grant})
        )
      end)
      |> append_op(
        root,
        :command,
        {:post, ["Opening the matter for neighborhood review."]},
        root_cap.id
      )
      |> append_op(
        neighbor,
        :command,
        {:post, ["Timber deck keeps maintenance local and within budget."]},
        resident_grant.id
      )

    log =
      transfer_role(log, root, root_cap, steward, :clerk,
        ops: [:set_summary, :post, :close_matter, :reopen_matter]
      )

    _ = Lattice.state(Matter, log)
    log
  end

  defp build_toolshed_logs(root, steward, neighbor) do
    shed_replica = Authority.bind_replica("replica:shed:maple-block-demo", root.pub)
    tool_replica = Authority.bind_replica("replica:tool:tile-saw-demo", root.pub)

    shed_cap =
      Delegation.genesis(root, shed_replica,
        ops: [:set_name, :vouch_in, :drop_neighbor, :list_tool, :delist_tool, :post_bulletin],
        roles: [:steward]
      )

    shed_invite =
      attenuate(root, shed_cap, neighbor.pub,
        ops: [:vouch_in, :list_tool],
        expires_epoch: 10
      )

    shed =
      Log.new(shed_replica)
      |> Log.append!(Op.new(root, shed_replica, [], :authority, {:genesis, shed_cap, %{}}))
      |> append_op(root, :command, {:set_name, ["Maple Block Demo Toolshed"]}, shed_cap.id)
      |> append_op(root, :command, {:vouch_in, [steward.realm_id]}, shed_cap.id)
      |> then(fn l ->
        Log.append!(
          l,
          Op.new(root, shed_replica, Log.frontier(l), :authority, {:grant, shed_invite})
        )
      end)
      |> append_op(neighbor, :command, {:vouch_in, [neighbor.realm_id]}, shed_invite.id)
      |> append_op(root, :command, {:list_tool, [tool_replica]}, shed_cap.id)
      |> transfer_role(root, shed_cap, steward, :steward,
        ops: [:vouch_in, :list_tool, :post_bulletin]
      )

    tool_cap =
      Lattice.Authority.Delegation.genesis(root, tool_replica,
        ops: [:describe, :note_condition, :custody_transfer],
        roles: [:custody]
      )

    tool_grant =
      attenuate(root, tool_cap, neighbor.pub, ops: [:describe, :note_condition])

    tool =
      Log.new(tool_replica)
      |> Log.append!(Op.new(root, tool_replica, [], :authority, {:genesis, tool_cap, %{}}))
      |> then(fn l ->
        Log.append!(
          l,
          Op.new(root, tool_replica, Log.frontier(l), :authority, {:grant, tool_grant})
        )
      end)
      |> append_op(root, :command, {:describe, ["Tile saw, 7in wet blade"]}, tool_cap.id)
      |> append_op(
        root,
        :command,
        {:note_condition, ["New blade fitted; ready to lend."]},
        tool_cap.id
      )

    # The tool opens out and overdue (row 763, D-1010): a visitor can never sign a beacon, so the
    # lapse is part of the fixture. The neighbor asks for the tool, the root hands it over with the
    # neighbor's consent and a leased borrow grant, and the root beacons past the lease. This is
    # before the custody role is handed on, while the root is still its holder.
    tool = lend_tool(tool, root, neighbor, tool_cap)

    tool =
      transfer_role(tool, root, tool_cap, steward, :custody,
        ops: [:describe, :note_condition, :custody_transfer]
      )

    _ = Lattice.state(Shed, shed)
    _ = Lattice.state(Tool, tool)
    {shed, tool}
  end

  @loan_due_epoch 1
  @loan_beacon_epoch 2

  defp lend_tool(log, root, neighbor, %Delegation{} = tool_cap) do
    request =
      Op.new(
        neighbor,
        log.replica,
        Log.frontier(log),
        :inbox,
        {:request, "custody", {:custody_transfer, []}}
      )

    log = Log.append!(log, request)
    consent = Lattice.Authority.Consent.sign_custody(neighbor, log.replica, request.id, root.pub)

    lease =
      attenuate(root, tool_cap, neighbor.pub,
        ops: [:note_condition],
        expires_epoch: @loan_due_epoch
      )

    log
    |> append_op(
      root,
      :command,
      {:custody_transfer, [neighbor.pub, request.id, consent]},
      tool_cap.id
    )
    |> then(fn l ->
      Log.append!(l, Op.new(root, l.replica, Log.frontier(l), :authority, {:grant, lease}))
    end)
    |> then(fn l ->
      Log.append!(
        l,
        Op.new(root, l.replica, Log.frontier(l), :authority, {:beacon, @loan_beacon_epoch})
      )
    end)
  end

  defp attenuate(issuer, %Delegation{} = parent, audience_pub, opts) do
    Delegation.new(issuer, parent.replica, audience_pub, Keyword.put(opts, :parent_id, parent.id))
  end

  # The root's last op in a log for `role`: a transfer to `holder` with fewer ops than the root's
  # genesis delegation, parented on it.
  defp transfer_role(log, root, %Delegation{} = genesis_cap, holder, role, opts) do
    delegation =
      Delegation.new(root, log.replica, holder.pub,
        ops: Keyword.fetch!(opts, :ops),
        roles: [role],
        parent_id: genesis_cap.id
      )

    Log.append!(
      log,
      Op.new(root, log.replica, Log.frontier(log), :authority, {:transfer, role, delegation, 0})
    )
  end

  defp append_op(log, identity, kind, body, cap_id) do
    op = Op.new(identity, log.replica, Log.frontier(log), kind, body, cap: cap_id)
    Log.append!(log, op)
  end
end

DemoEcosystemPrepare.run(System.argv())
