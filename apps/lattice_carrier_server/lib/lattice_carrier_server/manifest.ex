defmodule LatticeCarrierServer.Manifest do
  @moduledoc """
  Fail-closed loader for the pilot carrier deployment manifest.

  A manifest describes one supervised carrier deployment: one isolated
  `LatticeCarrierServer` instance per pilot replica, each bound to a loopback
  listener, plus an optional loopback health listener. Identity material is
  never inline: each instance names an identity secret file containing a
  32-byte Ed25519 private seed as 64 hex characters, readable only by the
  service user. A missing or corrupt manifest, identity file, or log file
  refuses startup — the runtime never mints a fresh identity or creates a new
  community.

  Every load error is `{:error, {:invalid_manifest, detail}}` where `detail`
  carries paths and atoms only, never secret bytes.
  """

  import Bitwise, only: [&&&: 2]

  alias Lattice.Authority.ContinuationCertificate
  alias Lattice.Identity
  alias LatticeCarrierServer.Secret

  defstruct [:health, :instances, :sha256]

  @type instance :: %{
          ref: {:instance, pos_integer()},
          name: String.t(),
          realm: String.t(),
          identity: Secret.t(),
          identity_file: Path.t(),
          pub: binary(),
          log_file: Path.t(),
          log_identity: {non_neg_integer(), non_neg_integer(), non_neg_integer()},
          listener: [
            {:ip, :inet.ip_address()} | {:port, :inet.port_number()} | {:route, String.t()}
          ],
          route: String.t() | nil,
          trusted_peers: %{String.t() => binary()},
          relay_realms: [String.t()],
          state_reporter: module() | nil
        }

  @type t :: %__MODULE__{
          health: [ip: :inet.ip_address(), port: :inet.port_number()] | nil,
          instances: [instance()],
          sha256: binary()
        }

  # Inline secret material is rejected outright: identity comes from
  # `identity_file` and nothing else. Argv/env seeds are unsupported.
  @forbidden_instance_keys ~w(seed identity_seed identity priv private_key secret)
  @max_instances 64

  # State reporters are named symbolically and resolved through this
  # whitelist; a manifest cannot inject an arbitrary module.
  @state_reporters %{"township" => Township.CarrierStateReport}

  @spec load(Path.t()) :: {:ok, t()} | {:error, {:invalid_manifest, term()}}
  def load(path) when is_binary(path) do
    expanded_path = Path.expand(path)
    base_dir = Path.dirname(expanded_path)

    with :ok <- validate_manifest_integrity(expanded_path),
         {:ok, bytes} <- read_manifest(path),
         {:ok, decoded} <- decode_manifest(bytes),
         {:ok, manifest} <- parse(decoded, base_dir, expanded_path) do
      # Digest of the exact bytes parsed, so a caller never pairs this
      # configuration with a digest of a later file.
      {:ok, %{manifest | sha256: :crypto.hash(:sha256, bytes)}}
    else
      {:error, {:invalid_manifest, _detail} = reason} -> {:error, reason}
      {:error, detail} -> {:error, {:invalid_manifest, detail}}
    end
  end

  @doc "Read-only inspection of unpublished manifest bytes; this does not make a deployment bootable."
  @spec review_bytes(binary(), Path.t()) :: {:ok, t()} | {:error, term()}
  def review_bytes(bytes, future_path) when is_binary(bytes) and byte_size(bytes) <= 1_048_576 do
    expanded = Path.expand(future_path)

    with {:ok, decoded} <- decode_manifest(bytes),
         {:ok, manifest} <- parse(decoded, Path.dirname(expanded), expanded) do
      {:ok, %{manifest | sha256: :crypto.hash(:sha256, bytes)}}
    end
  end

  def review_bytes(_, _), do: {:error, :manifest_corrupt}

  defp validate_manifest_integrity(path) do
    with {:ok, effective_uid} <- effective_uid(),
         :ok <- manifest_file_permissions(path, effective_uid),
         :ok <- manifest_path_permissions(Path.dirname(path), effective_uid) do
      :ok
    end
  end

  defp manifest_file_permissions(path, effective_uid) do
    case File.lstat(path) do
      {:ok, %File.Stat{type: :regular, mode: mode, uid: uid}}
      when uid in [0, effective_uid] and (mode &&& 0o022) == 0 ->
        :ok

      {:ok, _stat} ->
        {:error, {:manifest_file_permissions, path}}

      {:error, reason} ->
        {:error, {:manifest_unreadable, path, reason}}
    end
  end

  defp manifest_path_permissions(path, effective_uid) do
    case File.lstat(path) do
      {:ok, %File.Stat{type: :directory, mode: mode, uid: uid}}
      when uid in [0, effective_uid] and (mode &&& 0o022) == 0 ->
        parent = Path.dirname(path)

        if parent == path do
          :ok
        else
          manifest_path_permissions(parent, effective_uid)
        end

      _untrusted ->
        {:error, {:manifest_path_permissions, path}}
    end
  end

  defp read_manifest(path) do
    case File.read(path) do
      {:ok, bytes} -> {:ok, bytes}
      {:error, reason} -> {:error, {:manifest_unreadable, path, reason}}
    end
  end

  defp decode_manifest(bytes) do
    case Jason.decode(bytes) do
      {:ok, decoded} when is_map(decoded) -> {:ok, decoded}
      _other -> {:error, :manifest_corrupt}
    end
  end

  defp parse(%{"version" => 1, "instances" => instances}, _base_dir, _manifest_path)
       when is_list(instances) and length(instances) > @max_instances,
       do: {:error, :too_many_instances}

  defp parse(%{"version" => 1, "instances" => instances} = decoded, base_dir, manifest_path)
       when is_list(instances) and instances != [] do
    with {:ok, health} <- parse_health(Map.get(decoded, "health")),
         {:ok, parsed} <- parse_instances(instances, base_dir),
         :ok <- validate_unique(parsed, manifest_path) do
      {:ok, %__MODULE__{health: health, instances: parsed}}
    end
  end

  defp parse(%{"version" => version}, _base_dir, _manifest_path) when version != 1,
    do: {:error, :unsupported_version}

  defp parse(_decoded, _base_dir, _manifest_path), do: {:error, :manifest_corrupt}

  defp parse_health(nil), do: {:ok, nil}

  defp parse_health(%{"ip" => ip, "port" => port}) do
    with {:ok, address} <- parse_loopback_ip(ip, :health),
         {:ok, port} <- parse_port(port, :health) do
      {:ok, [ip: address, port: port]}
    end
  end

  defp parse_health(_health), do: {:error, {:invalid_listener, :health}}

  defp parse_instances(instances, base_dir) do
    instances
    |> Enum.with_index(1)
    |> Enum.reduce_while({:ok, []}, fn {instance, index}, {:ok, acc} ->
      case parse_instance(instance, base_dir, {:instance, index}) do
        {:ok, parsed} -> {:cont, {:ok, [parsed | acc]}}
        {:error, _detail} = error -> {:halt, error}
      end
    end)
    |> case do
      {:ok, parsed} -> {:ok, Enum.reverse(parsed)}
      error -> error
    end
  end

  defp parse_instance(instance, base_dir, instance_ref) when is_map(instance) do
    name = Map.get(instance, "name")

    with :ok <- reject_inline_secrets(instance, instance_ref),
         :ok <- require_string(name, :invalid_instance_name),
         :ok <- require_string(Map.get(instance, "realm"), {:invalid_realm, instance_ref}),
         {:ok, identity, pub, identity_file} <-
           load_identity(Map.get(instance, "identity_file"), Map.get(instance, "realm"), base_dir),
         {:ok, log_file, log_identity} <-
           require_log(Map.get(instance, "log_file"), base_dir, instance_ref),
         {:ok, listener} <- parse_listener(Map.get(instance, "listener"), instance_ref),
         {:ok, route} <- parse_route(Map.get(instance, "route"), instance_ref),
         {:ok, trusted_peers} <-
           parse_trusted_peers(Map.get(instance, "trusted_peers"), instance_ref),
         {:ok, relay_realms} <-
           parse_relay_realms(
             Map.get(instance, "relay_realms", []),
             trusted_peers,
             instance_ref
           ),
         {:ok, state_reporter} <-
           parse_state_reporter(Map.get(instance, "state_reporter"), instance_ref) do
      {:ok,
       %{
         ref: instance_ref,
         name: name,
         realm: Map.fetch!(instance, "realm"),
         identity: identity,
         identity_file: identity_file,
         pub: pub,
         log_file: log_file,
         log_identity: log_identity,
         # The route also rides in the listener options, so the runtime hands it
         # to the listener unchanged.
         listener: if(route, do: listener ++ [route: route], else: listener),
         route: route,
         trusted_peers: trusted_peers,
         relay_realms: relay_realms,
         state_reporter: state_reporter
       }}
    end
  end

  defp parse_instance(_instance, _base_dir, _instance_ref), do: {:error, :manifest_corrupt}

  defp reject_inline_secrets(instance, name) do
    case Enum.find(@forbidden_instance_keys, &Map.has_key?(instance, &1)) do
      nil -> :ok
      key -> {:error, {:inline_secret_rejected, name, key}}
    end
  end

  defp require_string(value, _detail) when is_binary(value) and byte_size(value) > 0, do: :ok
  defp require_string(_value, detail), do: {:error, detail}

  @doc """
  Read one identity file under the same policy as a manifest's: a regular file
  owned by the service uid, no group or other bits, 64 hex characters. Returns
  the identity wrapped in `Secret` and its public key. The error carries paths
  and atoms only, never file contents.
  """
  @spec read_identity_file(Path.t(), String.t()) ::
          {:ok, Secret.t(), binary()} | {:error, term()}
  def read_identity_file(path, realm) when is_binary(path) and is_binary(realm) do
    expanded = Path.expand(path)

    with {:ok, identity, pub, _path} <- load_identity(expanded, realm, Path.dirname(expanded)),
         do: {:ok, identity, pub}
  end

  def read_identity_file(_path, _realm), do: {:error, :identity_file_required}

  defp load_identity(identity_file, realm, base_dir)
       when is_binary(identity_file) and is_binary(realm) do
    path = resolve(identity_file, base_dir)

    with {:ok, stat} <- identity_stat(path),
         :ok <- identity_permissions(stat, path),
         {:ok, seed} <- identity_seed(path) do
      {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
      identity = %Identity{realm_id: realm, pub: pub, priv: priv}
      {:ok, Secret.wrap(identity), pub, path}
    end
  end

  defp load_identity(_identity_file, _realm, _base_dir),
    do: {:error, :identity_file_required}

  defp identity_stat(path) do
    case File.stat(path) do
      {:ok, %File.Stat{type: :regular} = stat} -> {:ok, stat}
      {:ok, %File.Stat{}} -> {:error, {:identity_file_missing, path}}
      {:error, _reason} -> {:error, {:identity_file_missing, path}}
    end
  end

  # The identity file must be private to the service user: any group/other
  # permission bit refuses startup.
  defp identity_permissions(%File.Stat{mode: mode, uid: uid}, path) do
    with true <- (mode &&& 0o077) == 0,
         {:ok, ^uid} <- effective_uid() do
      :ok
    else
      _invalid -> {:error, {:identity_file_permissions, path}}
    end
  end

  defp effective_uid do
    case System.cmd("id", ["-u"], stderr_to_stdout: true) do
      {output, 0} ->
        case Integer.parse(String.trim(output)) do
          {uid, ""} when uid >= 0 -> {:ok, uid}
          _invalid -> {:error, :invalid_uid}
        end

      {_output, _status} ->
        {:error, :uid_unavailable}
    end
  rescue
    error in [ErlangError] -> {:error, {:uid_unavailable, error.original}}
  end

  defp identity_seed(path) do
    with {:ok, contents} <- File.read(path),
         {:ok, seed} <- seed_from_contents(contents) do
      {:ok, seed}
    else
      # Never include file contents in the error: a partially corrupt file
      # may still hold recoverable secret bytes.
      _other -> {:error, {:identity_file_corrupt, path}}
    end
  end

  defp seed_from_contents(contents) do
    trimmed = String.trim(contents)

    with true <- byte_size(trimmed) == 64,
         {:ok, seed} <- Base.decode16(trimmed, case: :mixed) do
      {:ok, seed}
    else
      _other -> :error
    end
  end

  @doc false
  # The public key an identity file's exact contents derive, so a caller that
  # read the bytes once can bind their digest and key without a second read.
  @spec identity_public_key(binary()) :: {:ok, binary()} | :error
  def identity_public_key(contents) when is_binary(contents) do
    with {:ok, seed} <- seed_from_contents(contents) do
      {pub, _priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
      {:ok, pub}
    end
  end

  defp require_log(log_file, base_dir, name) when is_binary(log_file) do
    path = resolve(log_file, base_dir)

    case File.stat(path) do
      {:ok,
       %File.Stat{
         type: :regular,
         major_device: major_device,
         minor_device: minor_device,
         inode: inode
       }} ->
        {:ok, path, {major_device, minor_device, inode}}

      _other ->
        {:error, {:log_missing, name, path}}
    end
  end

  defp require_log(_log_file, _base_dir, name), do: {:error, {:log_missing, name, nil}}

  defp parse_listener(%{"ip" => ip, "port" => port}, name) do
    with {:ok, address} <- parse_loopback_ip(ip, name),
         {:ok, port} <- parse_port(port, name) do
      {:ok, [ip: address, port: port]}
    end
  end

  defp parse_listener(_listener, name), do: {:error, {:invalid_listener, name}}

  # An optional second path the listener serves beside "/carrier": "/r/" plus the
  # catalog's route nonce shape. Uniqueness is checked across instances.
  defp parse_route(nil, _name), do: {:ok, nil}

  defp parse_route("/r/" <> id = route, name) do
    if ContinuationCertificate.id?(id), do: {:ok, route}, else: {:error, {:invalid_route, name}}
  end

  defp parse_route(_route, name), do: {:error, {:invalid_route, name}}

  # Carrier instances serve loopback only; the public edge (TLS/WSS) is a
  # separate deployment concern (plan 158, WSS Deployment and Recovery).
  defp parse_loopback_ip(ip, name) when is_binary(ip) do
    case :inet.parse_address(String.to_charlist(ip)) do
      {:ok, {127, _b, _c, _d} = address} -> {:ok, address}
      {:ok, {0, 0, 0, 0, 0, 0, 0, 1} = address} -> {:ok, address}
      {:ok, _address} -> {:error, {:listener_not_loopback, name}}
      {:error, _reason} -> {:error, {:invalid_listener, name}}
    end
  end

  defp parse_loopback_ip(_ip, name), do: {:error, {:invalid_listener, name}}

  defp parse_port(0, name) do
    if Application.get_env(:lattice_carrier_server, :allow_ephemeral_manifest_ports, false) do
      {:ok, 0}
    else
      {:error, {:ephemeral_listener_port, name}}
    end
  end

  defp parse_port(port, _name) when is_integer(port) and port > 0 and port <= 65_535,
    do: {:ok, port}

  defp parse_port(_port, name), do: {:error, {:invalid_listener, name}}

  defp parse_trusted_peers(peers, name) when is_list(peers) and peers != [] do
    Enum.reduce_while(peers, {:ok, %{}}, fn
      %{"realm" => realm, "pubkey" => pubkey}, {:ok, acc}
      when is_binary(realm) and byte_size(realm) > 0 and is_binary(pubkey) ->
        with {:ok, decoded} <- Base.decode64(pubkey),
             true <- byte_size(decoded) == 32,
             false <- Map.has_key?(acc, realm) do
          {:cont, {:ok, Map.put(acc, realm, decoded)}}
        else
          _other -> {:halt, {:error, {:invalid_trusted_peer, name}}}
        end

      _peer, {:ok, _acc} ->
        {:halt, {:error, {:invalid_trusted_peer, name, nil}}}
    end)
  end

  defp parse_trusted_peers(_peers, name), do: {:error, {:invalid_trusted_peers, name}}

  defp parse_relay_realms(realms, trusted_peers, name) when is_list(realms) do
    if Enum.all?(realms, &(is_binary(&1) and Map.has_key?(trusted_peers, &1))) do
      {:ok, realms}
    else
      {:error, {:invalid_relay_realms, name}}
    end
  end

  defp parse_relay_realms(_realms, _trusted_peers, name),
    do: {:error, {:invalid_relay_realms, name}}

  defp parse_state_reporter(nil, _name), do: {:ok, nil}

  # The raw supplied value is never embedded in the refusal reason: an
  # operator could accidentally paste a copied seed/secret into this field,
  # and pilot_node.exs inspects the whole refusal reason to stderr, so any
  # value included here would break the no-secret-echo property this
  # loader exists to guarantee. A symbolic reason only.
  defp parse_state_reporter(reporter, _name) when is_binary(reporter) do
    case Map.fetch(@state_reporters, reporter) do
      {:ok, module} -> {:ok, module}
      :error -> {:error, :unknown_state_reporter}
    end
  end

  defp parse_state_reporter(_reporter, _name), do: {:error, :unknown_state_reporter}

  defp validate_unique(instances, manifest_path) do
    names = Enum.map(instances, & &1.name)

    ports =
      instances
      |> Enum.map(&Keyword.fetch!(&1.listener, :port))
      |> Enum.reject(&(&1 == 0))

    # Two instances sharing one log_file would each independently restore
    # from and atomic_dump to that shared path, so an acknowledged relay
    # accepted by one instance could be silently overwritten and lost by the
    # other's next dump — refuse regardless of distinct names/ports.
    log_files = Enum.map(instances, & &1.log_file)
    log_identities = Enum.map(instances, & &1.log_identity)
    identity_files = Enum.map(instances, & &1.identity_file)
    routes = instances |> Enum.map(& &1.route) |> Enum.reject(&is_nil/1)

    with {:ok, canonical_log_files} <- canonicalize_paths(log_files),
         {:ok, canonical_identity_files} <- canonicalize_paths(identity_files) do
      validate_unique_paths(
        names,
        ports,
        routes,
        log_files,
        log_identities,
        identity_files,
        canonical_log_files,
        canonical_identity_files,
        manifest_path
      )
    end
  end

  defp validate_unique_paths(
         names,
         ports,
         routes,
         log_files,
         log_identities,
         identity_files,
         canonical_log_files,
         canonical_identity_files,
         manifest_path
       ) do
    canonical_manifest =
      case canonicalize_existing_path(manifest_path, 64) do
        {:ok, path} -> path
        {:error, _reason} -> manifest_path
      end

    cond do
      Enum.uniq(names) != names ->
        {:error, :duplicate_instance_names}

      Enum.uniq(ports) != ports ->
        {:error, :duplicate_listener_ports}

      Enum.uniq(routes) != routes ->
        {:error, :duplicate_route}

      Enum.uniq(log_files) != log_files ->
        {:error, :duplicate_log_file}

      Enum.uniq(log_identities) != log_identities ->
        {:error, :duplicate_log_file}

      log_temp_namespace_collision?(log_files) ->
        {:error, :log_temp_namespace_collision}

      log_temp_namespace_collision?(canonical_log_files) ->
        {:error, :log_temp_namespace_collision}

      identity_log_temp_namespace_collision?(identity_files, log_files) ->
        {:error, :identity_log_temp_namespace_collision}

      identity_log_temp_namespace_collision?([manifest_path], log_files) ->
        {:error, :manifest_log_temp_namespace_collision}

      identity_log_temp_namespace_collision?([canonical_manifest], canonical_log_files) ->
        {:error, :manifest_log_temp_namespace_collision}

      identity_log_temp_namespace_collision?(
        canonical_identity_files,
        canonical_log_files
      ) ->
        {:error, :identity_log_temp_namespace_collision}

      true ->
        :ok
    end
  end

  # Startup cleanup removes every name in a log's temporary-file namespace as the
  # volume spells it. A volume that ignores case or Unicode form can spell a
  # configured path differently, so the paths are compared folded on every volume.
  defp log_temp_namespace_collision?(log_files) do
    log_files = Enum.map(log_files, &fold_path/1)

    Enum.any?(log_files, fn log_file ->
      Enum.any?(log_files, &String.starts_with?(&1, log_file <> ".tmp."))
    end)
  end

  defp identity_log_temp_namespace_collision?(identity_files, log_files) do
    Enum.any?(log_files, fn log_file ->
      prefix = fold_path(log_file) <> ".tmp."
      Enum.any?(identity_files, &String.starts_with?(fold_path(&1), prefix))
    end)
  end

  # Upcasing between the two downcases also folds letters such as U+017F and U+00DF
  # that a case-insensitive volume matches. Folding too much only refuses more.
  defp fold_path(path) do
    path
    |> String.normalize(:nfd)
    |> String.downcase()
    |> String.upcase()
    |> String.downcase()
    |> String.normalize(:nfd)
  end

  defp canonicalize_paths(paths) do
    Enum.reduce_while(paths, {:ok, []}, fn path, {:ok, acc} ->
      case canonicalize_existing_path(path, 64) do
        {:ok, canonical} -> {:cont, {:ok, [canonical | acc]}}
        {:error, _reason} -> {:halt, {:error, :path_resolution_failed}}
      end
    end)
    |> case do
      {:ok, canonical} -> {:ok, Enum.reverse(canonical)}
      error -> error
    end
  end

  defp canonicalize_existing_path(_path, 0), do: {:error, :too_many_symbolic_links}

  defp canonicalize_existing_path(path, remaining_links) do
    expanded = Path.expand(path)
    parts = Path.split(expanded)

    case first_symbolic_link(parts) do
      nil ->
        {:ok, expanded}

      {link_path, index} ->
        with {:ok, target} <- File.read_link(link_path) do
          resolved_target =
            if Path.type(target) == :absolute do
              target
            else
              Path.expand(target, Path.dirname(link_path))
            end

          suffix = Enum.drop(parts, index + 1)
          next_path = Enum.reduce(suffix, resolved_target, &Path.join(&2, &1))
          canonicalize_existing_path(next_path, remaining_links - 1)
        end
    end
  end

  defp first_symbolic_link(parts) do
    parts
    |> Enum.with_index()
    |> Enum.find_value(fn {_part, index} ->
      candidate = parts |> Enum.take(index + 1) |> Path.join()

      case File.lstat(candidate) do
        {:ok, %File.Stat{type: :symlink}} -> {candidate, index}
        _not_a_link -> nil
      end
    end)
  end

  defp resolve(path, base_dir), do: Path.expand(path, base_dir)

  @doc false
  @spec verify_identity(Path.t(), binary(), binary()) :: :ok | {:error, :identity_invalid}
  def verify_identity(path, realm, expected_pub)
      when is_binary(path) and is_binary(realm) and is_binary(expected_pub) do
    case load_identity(path, realm, Path.dirname(path)) do
      {:ok, _identity, ^expected_pub, ^path} -> :ok
      _invalid -> {:error, :identity_invalid}
    end
  end

  def verify_identity(_path, _realm, _expected_pub), do: {:error, :identity_invalid}
end
