defmodule LatticeCarrierServer.DemoSlots do
  @moduledoc """
  Demo scaffolding only (row 623): a labelled pool of demo slots, so a phone
  holding a demo-admitted key can start its own bounded Treehouse Space or
  Thread on a local or testbed demo relay.

  It is off unless `:lattice_carrier_server, :demo_slots` is set, and the only
  thing that sets it is `scripts/demo_relay_node.exs --slots-dir`. Nothing in
  `lib`, `config` or the manifest enables it, and
  `LatticeCarrierServer.Application` refuses to boot with it inside a release
  or without demo admission (`LatticeCarrierServer.DemoAdmission`), whose own
  refusals then apply.

  A claim is `POST /demo/slots/claim` on the loopback admit listener with
  `{"genesis": <carrier op frame>}`. The handler checks, without any state,
  that the frame decodes, that its content hash and author signature verify
  (`Lattice.Op.valid?/1`), that it is a structural genesis (no deps,
  `:authority`, `{:genesis, _, _}`), that its replica is in the bounded Space
  or Thread family (`Lattice.Authority.Continuation.family/1`), that the
  replica's root commitment binds the author's key, and that it delivers into
  an empty log. The owner then checks that the author holds a live demo
  admission row, that it holds no other claim, and that a slot and a claim
  token are free. A claim writes a fresh random transport identity and an
  empty `Lattice.Log.new(replica)` dump for the slot, commits `claims.json`,
  then starts one `LatticeCarrierServer` instance `{:demo_slot, n}` on
  loopback. The genesis itself is discarded; the relay authors nothing.

  On a slot the claimant dials as `"demo-slot-root"` (its trusted peer and
  only relay realm), so it is in the manifest-realm class: it keeps the
  reserve up to the slot ceiling and does not lapse with its admission row.
  Every other key must be demo-admitted and dials under its `"demo-key-"`
  realm, with the per-row budget and the admitted cutoff. Slot instances are
  scoped by `DemoAdmission.scoped?/1`, but their log limits are the slot
  limits below (`DemoAdmission.limits_for/1`), not the shared ones.

  Bounds (unmeasured on any hosted machine; configuration may only lower
  them):

    * 16 slots, one listener port each.
    * A lease of 7 days (row 819): a slot ends that long after its claim, in use
      or not. `claims.json` keeps the claim time in wall-clock seconds, so
      restarts do not extend it; a boot stamps an entry that has none, or one
      dated in the future, with the current time. Ending stops the instance,
      deletes the slot directory under the log target lock, then commits
      `claims.json` without the entry, so a slot is free only once its files are
      gone. A failed step leaves the slot claimed and down, and it is tried
      again; only a failed directory sync after the rename of `claims.json`
      frees the slot and fences fresh claims until the next boot. The next claim of that slot gets a new transport identity.
    * One claim per key, persisted in `claims.json`, so it survives restarts.
    * 6 new claims per hour; the bucket starts full. An idempotent re-claim
      of the same replica by the same key is free.
    * Per source (row 703, `LatticeCarrierServer.Source`), checked before the
      global bounds so that a refusal spends nothing: 4 new claims per hour
      and 6 held slots. `claims.json` keeps the SHA-256 of the claiming source
      (not anonymisation), so the held cap survives a restart; an entry
      written before row 703 names none and counts for nobody. Each may be
      configured up to the global default, which is also its value when no
      `:source_header` is set.
    * 8 KiB claim body.
    * Per-slot log ceiling (row 642): 512 KiB or 500 entries (served plus
      structurally quarantined), whichever comes first. It is a hard cap
      for every realm, the slot root included: each relay's candidate log
      is measured before the write and may reach the ceiling but never pass
      it. A claim whose empty log would pass it answers unavailable and
      writes nothing, and a boot that finds a claimed slot log above the
      effective ceiling (a lowered configuration, or a slot written before
      row 642) is refused (`:slot_log_exceeds_ceiling`) with every file
      left as it is, so a running pool never holds a slot log above it.
    * Per-slot admitted cutoff: 256 KiB or 250 entries, always clamped to at
      most half the effective ceiling, so the slot root keeps a reserve of
      at least 256 KiB / 250 entries that admitted keys cannot spend.
    * The 32 KiB per-row budget is DemoAdmission's own, shared with the
      Treehouse logs.
    * Min rule: each effective slot limit is the smaller of the slot limit
      and DemoAdmission's shared limit, with the cutoff then re-clamped to
      half the ceiling, so a slot is never looser than the shared logs.
    * Pool bound (`pool_bound_bytes/1`): with the defaults, at most
      8,524,800 B of slot files at rest (16 logs at the ceiling, identities
      and `claims.json`) and 17,048,576 B at peak (plus one temp or orphan
      log per slot and the `claims.json` temp). Every boot and owner restart
      removes orphaned `claims.json` temps before serving a claim (a failed
      removal refuses boot, `:claims_temp_cleanup`), so crashes cannot
      accumulate them. It also removes every slot directory above the
      configured slot count (only a claim that crashed before `claims.json`
      committed it leaves one there), after the boot refusals, so a lowered
      slot count does not leave one outside the bound (a failed removal
      refuses boot, `:uncommitted_slot_cleanup`).

  Slot claims, identities and logs survive restarts; admission rows do not.
  A claimed slot whose identity or log fails to restore stays down, is
  printed as `DEMO_SLOT_DOWN NN <reason>`, and is not recreated or
  reassigned before its lease ends. A crashed slot instance also stays down
  until the next boot (`restart: :temporary`). An earlier reset is an operator one: stop the relay,
  remove the slots directory, start it again. A boot whose configured slot
  count is below a claimed slot number is refused and leaves the claims as
  they are. If the slots directory cannot be synced after `claims.json` is
  renamed, that claim answers unavailable, its slot stays claimed and down,
  and the owner refuses every further new claim until the next boot. Every
  boot syncs every directory above the slots directory, up to `/`, and the
  slots directory itself before reading `claims.json`, and refuses
  (`:slots_dir_unsynced`) when it cannot. A new
  slot directory is synced before `claims.json` commits its claim.

  `GET /demo/slots/lease?slot=N&peer=<base64url key>` says whether the slot that
  dialed as that transport key is still open. A joiner never sees a claim reply,
  so this is how a phone tells an ended demo from a lost connection. The key is
  compared with the slot as it is now and nothing is remembered: any other key,
  an operator reset included, answers `ended`. The answer is the relay operator
  speaking, unsigned; it is no reason to delete anything.

  Boundary: the claim reads the genesis frame's hash and signature, the
  replica id string's root commitment, and whether that key holds a live
  admission row. It never calls `Lattice.Authority.root/1` or
  `Lattice.Authority.analyze/2` and never reads a delegation, capability,
  role or membership. The result is a transport-admission record naming
  which public key may dial a slot as `"demo-slot-root"`, the same kind of
  fact an operator writes into a manifest's trusted peers. Whether any op in
  a slot is honored is decided by readers alone. The relay operator can read
  every stored operation in every slot and can withhold any of them. Every
  demo-admitted key (and anyone can admit a key) can read every slot, so slot
  contents are public demo data. The relay holds no participant key, and slot
  carrier seeds are the relay's own transport identities.
  """

  alias Lattice.{Authority, Log, Op, Sync}
  alias Lattice.Authority.Continuation
  alias Lattice.Carrier.Wire

  @root_realm "demo-slot-root"
  @owner __MODULE__.Owner
  @body_limit 8 * 1_024
  @max_slots 16
  @origin ~r"\Ahttps://(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?::(\d{1,5}))?/?\z"

  # Row 642: per-slot log limits, lower than DemoAdmission's shared ones. The
  # effective limits are the per-field minimum of these and the shared ones
  # (`DemoAdmission.limits_for/1`).
  @defaults %{
    slots: @max_slots,
    claims_per_hour: 6,
    ceiling_bytes: 512 * 1_024,
    ceiling_ops: 500,
    admitted_cutoff_bytes: 256 * 1_024,
    admitted_cutoff_ops: 250,
    lease_s: 7 * 86_400
  }

  # Row 703: per-source bounds, configurable up to the matching global default.
  @source_defaults %{source_claims_per_hour: 4, source_slots: 6}
  @source_caps %{source_claims_per_hour: 6, source_slots: @max_slots}

  @log_limit_keys [:ceiling_bytes, :ceiling_ops, :admitted_cutoff_bytes, :admitted_cutoff_ops]

  # The bound on an empty slot log's dump (its replica id came from a claim
  # body), and on one claims.json entry.
  @empty_log_bytes @body_limit + 256
  @claim_entry_bytes @body_limit + 256
  @identity_bytes 64

  @type product :: :space | :thread
  @type claim_error ::
          :not_admitted
          | :key_claimed
          | :replica_claimed
          | :full
          | :unavailable
          | {:rate_limited, pos_integer()}

  @doc "The realm a slot's claimant dials under."
  @spec root_realm() :: String.t()
  def root_realm, do: @root_realm

  @doc "The claim body limit in bytes."
  @spec body_limit() :: pos_integer()
  def body_limit, do: @body_limit

  @doc """
  The defaults. Configuration may only lower them, except a per-source bound,
  which may be set up to the matching global default. Without a source header
  every visitor behind a proxy is one source, so there it is the global default.
  """
  @spec defaults() :: map()
  def defaults do
    source =
      if LatticeCarrierServer.Source.configured?(), do: @source_defaults, else: @source_caps

    Map.merge(@defaults, source)
  end

  @doc "The instance term of slot `n`."
  @spec instance(pos_integer()) :: {:demo_slot, pos_integer()}
  def instance(n) when is_integer(n), do: {:demo_slot, n}

  @doc "True when demo slots are configured. Reads the application env only."
  @spec enabled?() :: boolean()
  def enabled?, do: Application.get_env(:lattice_carrier_server, :demo_slots) != nil

  @doc "Child specs for the application supervisor; [] unless slots are configured."
  @spec child_specs() :: [Elixir.Supervisor.child_spec()]
  def child_specs do
    case Application.get_env(:lattice_carrier_server, :demo_slots) do
      nil -> []
      config -> [{__MODULE__.Supervisor, config}]
    end
  end

  @doc false
  @spec parse_config(term()) :: {:ok, map()} | :error
  def parse_config(config) when is_list(config) do
    allowed = [:dir, :base_port, :public_origin | Map.keys(defaults())]

    with true <- Keyword.keyword?(config),
         true <- Enum.all?(Keyword.keys(config), &(&1 in allowed)),
         {:ok, dir} <- Keyword.fetch(config, :dir),
         true <- is_binary(dir) and dir != "",
         base_port = Keyword.get(config, :base_port, 0),
         true <-
           base_port == 0 or (is_integer(base_port) and base_port in 1..(65_535 - @max_slots)),
         {:ok, origin} <- parse_origin(Keyword.get(config, :public_origin)),
         # The public routes name fixed ports, so ephemeral listeners cannot serve them.
         true <- origin == nil or base_port != 0,
         {:ok, limits} <- parse_limits(config) do
      {:ok, %{dir: Path.expand(dir), base_port: base_port, public_origin: origin, limits: limits}}
    else
      _invalid -> :error
    end
  end

  def parse_config(_config), do: :error

  defp parse_origin(nil), do: {:ok, nil}

  # Fail-closed: a DNS host and an optional decimal port in 1..65535, with
  # nothing else in the authority, so a claim reply never names an
  # unusable wss URL.
  defp parse_origin(origin) when is_binary(origin) do
    case host_bounded(origin) && Regex.run(@origin, origin) do
      [_whole] -> {:ok, String.trim_trailing(origin, "/")}
      [_whole, port] when port != "" -> port_origin(origin, String.to_integer(port))
      _other -> :error
    end
  end

  defp parse_origin(_origin), do: :error

  # A DNS name is at most 253 bytes in text form; each label's 63 is in @origin.
  defp host_bounded("https://" <> authority) do
    host = authority |> String.split(["/", ":"], parts: 2) |> hd()
    byte_size(host) <= 253
  end

  defp host_bounded(_origin), do: false

  defp port_origin(origin, port) when port in 1..65_535,
    do: {:ok, String.trim_trailing(origin, "/")}

  defp port_origin(_origin, _port), do: :error

  defp parse_limits(config) do
    defaults()
    |> Enum.reduce_while({:ok, %{}}, fn {key, default}, {:ok, acc} ->
      case Keyword.get(config, key, default) do
        value when is_integer(value) and value >= 0 ->
          {:cont, {:ok, Map.put(acc, key, min(value, Map.get(@source_caps, key, default)))}}

        _invalid ->
          {:halt, :error}
      end
    end)
    |> case do
      {:ok, limits} -> {:ok, clamp_cutoff(limits)}
      :error -> :error
    end
  end

  @doc """
  Clamp an admitted cutoff to at most half its ceiling, so the slot root keeps
  a reserve of at least half the log for itself.
  """
  @spec clamp_cutoff(map()) :: map()
  def clamp_cutoff(limits) do
    %{
      limits
      | admitted_cutoff_bytes: min(limits.admitted_cutoff_bytes, div(limits.ceiling_bytes, 2)),
        admitted_cutoff_ops: min(limits.admitted_cutoff_ops, div(limits.ceiling_ops, 2))
    }
  end

  @doc """
  The configured per-slot log limits (row 642), or nil when slots are not
  configured or the configuration is invalid (callers fail closed). These are
  the slot's own limits; `DemoAdmission.limits_for/1` composes them with the
  shared ones.
  """
  @spec log_limits() ::
          %{
            ceiling_bytes: non_neg_integer(),
            ceiling_ops: non_neg_integer(),
            admitted_cutoff_bytes: non_neg_integer(),
            admitted_cutoff_ops: non_neg_integer()
          }
          | nil
  def log_limits do
    case parse_config(Application.get_env(:lattice_carrier_server, :demo_slots)) do
      {:ok, %{limits: limits}} -> Map.take(limits, @log_limit_keys)
      :error -> nil
    end
  end

  @doc """
  The bound on the slot pool's bytes on the volume (row 642), from the slot
  count (`:slots`, the maximum when absent) and the per-slot `:ceiling_bytes`.
  `at_rest` counts every slot log at its ceiling (or the empty-log bound if
  that is larger), its identity file, and its `claims.json` entry. `peak`
  adds one live or orphaned temp log per slot and the `claims.json` temp.
  """
  @spec pool_bound_bytes(map()) :: %{at_rest: non_neg_integer(), peak: non_neg_integer()}
  def pool_bound_bytes(limits \\ @defaults) do
    slots = Map.get(limits, :slots, @max_slots)
    log = max(Map.fetch!(limits, :ceiling_bytes), @empty_log_bytes)
    at_rest = slots * (log + @identity_bytes) + slots * @claim_entry_bytes
    %{at_rest: at_rest, peak: at_rest + slots * log + slots * @claim_entry_bytes}
  end

  @doc """
  The stateless claim checks on one carrier op frame: it decodes, its hash and
  author signature verify, it is a structural genesis, its replica is in the
  bounded Space or Thread family, the replica's root commitment binds the
  author, and it delivers into an empty log. Pure; nothing is stored.
  """
  @spec check_genesis(term()) ::
          {:ok, Op.t(), product()}
          | {:error, :malformed | :bad_genesis | :not_bound | :unsupported_family}
  def check_genesis(frame) do
    with {:ok, op} <- decode(frame),
         :ok <- signed(op),
         :ok <- structural(op),
         {:ok, product} <- family(op.replica),
         :ok <- bound(op),
         :ok <- deliverable(op) do
      {:ok, op, product}
    end
  end

  defp decode(frame) when is_map(frame) do
    case Wire.decode_op(frame) do
      {:ok, %Op{} = op} -> {:ok, op}
      _error -> {:error, :malformed}
    end
  rescue
    _error -> {:error, :malformed}
  end

  defp decode(_frame), do: {:error, :malformed}

  defp signed(%Op{author: <<_::256>>} = op) do
    if Op.valid?(op), do: :ok, else: {:error, :bad_genesis}
  rescue
    _error -> {:error, :bad_genesis}
  end

  defp signed(_op), do: {:error, :bad_genesis}

  defp structural(%Op{deps: [], kind: :authority, body: {:genesis, _delegation, _policies}}),
    do: :ok

  defp structural(_op), do: {:error, :bad_genesis}

  defp family(replica) do
    case Continuation.family(replica) do
      {:bounded, product} when product in [:space, :thread] -> {:ok, product}
      _other -> {:error, :unsupported_family}
    end
  rescue
    _error -> {:error, :unsupported_family}
  end

  defp bound(%Op{replica: replica, author: author}) do
    with [name, _tag] <- String.split(replica, "#root:", parts: 2),
         ^replica <- Authority.bind_replica(name, author) do
      :ok
    else
      _other -> {:error, :not_bound}
    end
  rescue
    _error -> {:error, :not_bound}
  end

  defp deliverable(%Op{id: id, replica: replica} = op) do
    case Sync.deliver(Log.new(replica), [op]) do
      {_log, %{accepted: [^id]}} -> :ok
      _other -> {:error, :bad_genesis}
    end
  rescue
    _error -> {:error, :bad_genesis}
  end

  @doc """
  The stateful claim for a genesis that passed `check_genesis/1`. Only the
  replica id, the author's public key and the hash of the requester's
  `LatticeCarrierServer.Source` key reach the owner.
  """
  @spec claim(Op.t(), product(), LatticeCarrierServer.Source.t() | :local) ::
          {:ok, map()} | {:error, claim_error()}
  def claim(%Op{replica: replica, author: <<_::256>> = root}, product, source \\ :local)
      when product in [:space, :thread] do
    hash = :crypto.hash(:sha256, to_string(source))
    GenServer.call(@owner, {:claim, replica, root, product, hash}, 60_000)
  catch
    :exit, _reason -> {:error, :unavailable}
  end

  @doc "The claim reply of a claimed, running slot, or nil."
  @spec route(pos_integer()) :: map() | nil
  def route(n) when is_integer(n) do
    GenServer.call(@owner, {:route, n})
  catch
    :exit, _reason -> nil
  end

  @doc """
  Whether slot `n` still runs under the transport key `peer`: open until a unix
  time in seconds, ended, or unavailable when the slot is claimed but down.
  """
  @spec lease(pos_integer(), binary()) :: {:open, integer()} | :ended | :unavailable
  def lease(n, <<_::256>> = peer) when n in 1..@max_slots do
    GenServer.call(@owner, {:lease, n, peer})
  catch
    :exit, _reason -> :unavailable
  end

  @doc "`{claimed, total}` once the owner runs, or nil. Down slots count as claimed."
  @spec status() :: {non_neg_integer(), non_neg_integer()} | nil
  def status do
    GenServer.call(@owner, :status)
  catch
    :exit, _reason -> nil
  end

  @doc false
  @spec label(pos_integer()) :: String.t()
  def label(n), do: n |> Integer.to_string() |> String.pad_leading(2, "0")

  defmodule Supervisor do
    @moduledoc false
    use Elixir.Supervisor

    alias LatticeCarrierServer.DemoSlots

    @spec start_link(term()) :: Elixir.Supervisor.on_start()
    def start_link(config),
      do: Elixir.Supervisor.start_link(__MODULE__, config, name: __MODULE__)

    @impl Elixir.Supervisor
    def init(config) do
      # rest_for_one: an instances-supervisor restart also restarts the owner,
      # which restores every claimed slot from its log.
      Elixir.Supervisor.init(
        [
          {DynamicSupervisor, name: DemoSlots.Instances, strategy: :one_for_one},
          {DemoSlots.Owner, config}
        ],
        strategy: :rest_for_one
      )
    end
  end

  defmodule Owner do
    @moduledoc false
    use GenServer

    require Logger

    alias Lattice.Log
    alias LatticeCarrierServer.{DemoAdmission, DemoSlots, Durability, Holder, Listener, Manifest}

    @claims "claims.json"
    @end_retry_s 60

    @spec start_link(term()) :: GenServer.on_start()
    def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

    @impl GenServer
    def init(config) do
      Enum.each([Treehouse.Space, Treehouse.Thread], &Code.ensure_loaded!/1)

      # Test seam only: a `LatticeCarrierServer.Durability` module for the
      # slots directory. Nothing outside the tests sets it.
      durability =
        Application.get_env(:lattice_carrier_server, :demo_slots_durability, Durability.Posix)

      with {:ok, parsed} <- parse(config),
           :ok <- private_dir(durability, parsed.dir),
           :ok <- synced_dir(durability, parsed.dir),
           :ok <- orphaned_claims_temps(durability, parsed.dir),
           {:ok, claims} <- read_claims(parsed.dir),
           :ok <- within_limit(claims, parsed.limits.slots),
           :ok <- within_ceiling(claims, parsed),
           :ok <- uncommitted_slot_dirs(durability, claims, parsed),
           :ok <- stop_running_slots(),
           :ok <- ports_free(parsed) do
        state =
          Map.merge(parsed, %{
            claims: claims,
            pubs: %{},
            # slot => its running instance supervisor
            pids: %{},
            timer: nil,
            # slot => when a failed end may be tried again (monotonic ms)
            retry_at: %{},
            tokens: parsed.limits.claims_per_hour * 1.0,
            refilled_at: DemoAdmission.now(),
            # source hash => %{tokens, refilled_at}
            sources: %{},
            fenced: false,
            durability: durability
          })

        state = state |> start_leases() |> end_slots()
        {:ok, state.claims |> Enum.sort() |> Enum.reduce(state, &restore_slot/2) |> arm()}
      else
        {:error, reason} -> {:stop, {:demo_slots_refused, reason}}
      end
    end

    defp parse(config) do
      case DemoSlots.parse_config(config) do
        {:ok, parsed} -> {:ok, parsed}
        :error -> {:error, :invalid_config}
      end
    end

    # lstat before chmod: chmod follows a symlink, so a symlinked slots
    # directory is refused before its target's mode is touched.
    defp private_dir(durability, dir) do
      with :ok <- File.mkdir_p(dir),
           {:ok, %File.Stat{type: :directory}} <- File.lstat(dir),
           :ok <- File.chmod(dir, 0o700),
           {:ok, %File.Stat{type: :directory, mode: mode}} <- File.lstat(dir),
           0o700 <- Bitwise.band(mode, 0o777) do
        synced_parents(durability, dir)
      else
        _other -> {:error, :slots_dir}
      end
    end

    # The entry of a directory lives in its parent, so every directory above
    # the slots dir is synced, deepest first, before any claim is served;
    # otherwise a host crash could drop a fresh slots directory and every
    # claim acknowledged in it. The walk goes to "/" on every boot: which
    # ancestors an earlier boot created, and whether their entries were ever
    # synced, is not recorded anywhere. A failure refuses boot.
    defp synced_parents(durability, dir) do
      parent = Path.dirname(dir)

      cond do
        parent == dir -> :ok
        durability.sync_directory(parent) == :ok -> synced_parents(durability, parent)
        true -> {:error, :slots_dir_unsynced}
      end
    end

    # Every boot (and owner restart) syncs the slots directory before it
    # reads claims.json, so a claim whose rename was never synced is not
    # restored and handed out unless this sync now succeeds; a directory
    # that cannot be synced refuses boot.
    defp synced_dir(durability, dir) do
      case durability.sync_directory(dir) do
        :ok -> :ok
        {:error, _reason} -> {:error, :slots_dir_unsynced}
      end
    end

    # Configuration may lower the slot count below the claims already on
    # disk; that boot is refused and the claims are left untouched, so the
    # configured bound holds across restarts.
    defp within_limit(claims, slots) do
      if Enum.all?(Map.keys(claims), &(&1 <= slots)),
        do: :ok,
        else: {:error, :claims_exceed_slots}
    end

    # A crash between a claims.json temp write and its rename leaves the
    # uniquely named temp behind; every boot (and owner restart) removes them
    # before any claim is served, so retried crashes cannot accumulate temps
    # past the pool bound. A failed removal refuses boot.
    # The unlinks are synced before boot goes on (Codex on #277): otherwise a
    # second host crash could roll a removal back while keeping a new temp, so
    # orphans would pile up past the pool bound across repeated crashes.
    defp orphaned_claims_temps(durability, dir) do
      prefix = @claims <> ".tmp."

      orphans? =
        match?({:ok, entries} when is_list(entries), File.ls(dir)) and
          Enum.any?(File.ls!(dir), &String.starts_with?(&1, prefix))

      case Durability.cleanup_orphaned_temps(Path.join(dir, @claims)) do
        :ok when orphans? -> synced_dir(durability, dir)
        :ok -> :ok
        {:error, _reason} -> {:error, :claims_temp_cleanup}
      end
    end

    # Row 642: no claimed slot log may exceed the effective slot ceiling, so
    # configuration that lowers the ceiling below a log on disk refuses boot
    # and leaves every file untouched, like a lowered slot count. The size is
    # checked from the file first, so an oversized file that is not a log
    # refuses too; entries are counted from a log that restores. A log that
    # fails to restore under the ceiling is left to start_slot, which keeps
    # that slot down. The effective limits are the minimum of the shared
    # admission limits and the slot's own, so the slot's own limits alone may
    # be looser. When demo admission is configured but its limits are not
    # readable (an owner restart overlapping an admission restart), boot is
    # refused (`admission_limits_unavailable`) rather than checked against the
    # looser slot limits. Without demo admission no key can relay into a slot,
    # and the slot's own limits are the effective ones.
    defp within_ceiling(claims, parsed) do
      # Resolved before the scan, so an empty pool also refuses while admission
      # is configured but unreadable (CodeRabbit on #277).
      with {:ok, limits} <- ceiling_limits(parsed) do
        Enum.reduce_while(Enum.sort(claims), :ok, fn {n, _claim}, :ok ->
          log_path = Path.join(slot_dir(parsed, n), "log")

          if over_ceiling?(log_path, limits),
            do: {:halt, {:error, :slot_log_exceeds_ceiling}},
            else: {:cont, :ok}
        end)
      end
    end

    # The effective limits are the same for every slot (`limits_for/1` ignores
    # the slot number), so slot 1 stands for all of them.
    defp ceiling_limits(state) do
      case DemoAdmission.limits_for(DemoSlots.instance(1)) do
        %{} = limits ->
          {:ok, limits}

        nil ->
          if Application.get_env(:lattice_carrier_server, :demo_admission) == nil,
            do: {:ok, state.limits},
            else: {:error, :admission_limits_unavailable}
      end
    end

    defp over_ceiling?(log_path, limits) do
      case File.stat(log_path) do
        {:ok, %File.Stat{size: size}} when size > limits.ceiling_bytes ->
          true

        {:ok, _stat} ->
          case entry_count(log_path) do
            {:ok, count} -> count > limits.ceiling_ops
            :error -> false
          end

        {:error, _reason} ->
          false
      end
    end

    # A plain read: no temp cleanup or lock while an owner restart may still
    # find the previous holders running. A dump that decodes into fields of
    # the wrong shape (or raises while decoding) is not counted; start_slot
    # then keeps that slot down instead of the whole boot failing.
    defp entry_count(log_path) do
      with {:ok, %Log{} = log} <- Log.restore(log_path),
           :ok <- Holder.validate_log(log) do
        {:ok, entries(log)}
      else
        _other -> :error
      end
    rescue
      _error -> :error
    end

    defp entries(%Log{ops: ops, quarantine: quarantine}), do: map_size(ops) + length(quarantine)

    # A claim that crashed after writing its slot directory but before
    # claims.json committed it leaves an uncommitted directory. One within
    # the configured slot count stays inside the pool bound and the next
    # claim of that slot overwrites it; one above a lowered count would sit
    # outside the bound forever. Every boot (and owner restart) removes each
    # slot directory above the configured count, after the refusals above
    # (which leave every file as it is, and refuse any claim above the
    # count), so none of them is committed and no instance runs for one. A
    # failed removal refuses boot.
    defp uncommitted_slot_dirs(durability, claims, parsed) do
      dirs =
        (parsed.limits.slots + 1)..DemoSlots.defaults().slots//1
        |> Enum.reject(&Map.has_key?(claims, &1))
        |> Enum.map(&slot_dir(parsed, &1))
        |> Enum.filter(&File.exists?/1)

      removed =
        Enum.reduce_while(dirs, :ok, fn dir, :ok ->
          case File.rm_rf(dir) do
            {:ok, _removed} -> {:cont, :ok}
            {:error, _reason, _path} -> {:halt, {:error, :uncommitted_slot_cleanup}}
          end
        end)

      # Synced like the orphaned temps above, so a removal survives a crash.
      case removed do
        :ok when dirs != [] -> synced_dir(durability, parsed.dir)
        other -> other
      end
    end

    defp read_claims(dir) do
      case File.read(Path.join(dir, @claims)) do
        {:ok, json} -> decode_claims(json)
        {:error, :enoent} -> {:ok, %{}}
        {:error, _reason} -> {:error, :claims_unreadable}
      end
    end

    defp decode_claims(json) do
      with {:ok, %{"version" => 1, "claims" => entries}} when is_list(entries) <-
             Jason.decode(json),
           {:ok, claims} <- decode_entries(entries) do
        {:ok, claims}
      else
        _invalid -> {:error, :claims_unreadable}
      end
    end

    defp decode_entries(entries) do
      Enum.reduce_while(entries, {:ok, %{}}, fn entry, {:ok, acc} ->
        case decode_entry(entry) do
          {:ok, n, claim} when not is_map_key(acc, n) -> {:cont, {:ok, Map.put(acc, n, claim)}}
          _invalid -> {:halt, :error}
        end
      end)
    end

    defp decode_entry(
           %{"slot" => n, "replica" => replica, "root" => root, "product" => product} = entry
         )
         when is_integer(n) and n in 1..16 and is_binary(replica) and is_binary(root) and
                product in ["space", "thread"] do
      with {:ok, <<_::256>> = pub} <- Base.decode64(root),
           {:ok, source} <- decode_source(Map.fetch(entry, "source")),
           {:ok, claimed_at} <- decode_claimed_at(Map.fetch(entry, "claimed_at")) do
        claim = %{replica: replica, root: pub, product: String.to_existing_atom(product)}
        {:ok, n, Map.merge(claim, %{source: source, claimed_at: claimed_at})}
      else
        _invalid -> :error
      end
    end

    defp decode_entry(_entry), do: :error

    # An entry written before row 703 has no source. A present but malformed
    # one is damaged state, refused like any other damaged field.
    defp decode_source(:error), do: {:ok, nil}

    defp decode_source({:ok, encoded}) when is_binary(encoded) do
      case Base.decode64(encoded) do
        {:ok, <<_::256>> = hash} -> {:ok, hash}
        _invalid -> :error
      end
    end

    defp decode_source({:ok, _other}), do: :error

    # An entry written before row 819 has no claim time; stamp_claims/2 gives it one.
    defp decode_claimed_at(:error), do: {:ok, nil}
    defp decode_claimed_at({:ok, at}) when is_integer(at) and at >= 0, do: {:ok, at}
    defp decode_claimed_at({:ok, _other}), do: :error

    # claims.json keeps the claim time by the system clock; a running owner counts
    # each lease down on the monotonic clock, so a step of the system clock ends
    # or prolongs nothing until the next boot reads the claim times again.
    #
    # A claim without a time, or dated in the future by a clock that was wrong,
    # starts its lease at this boot. A failed write is only logged: the time is
    # held in memory and goes out with the next claims commit.
    defp start_leases(state) do
      now = System.system_time(:second)

      claims =
        Map.new(state.claims, fn {n, c} ->
          at = min(c.claimed_at, now)

          {n,
           Map.merge(c, %{claimed_at: at, deadline: deadline(at + state.limits.lease_s - now)})}
        end)

      stamped? = Enum.any?(claims, fn {n, c} -> c.claimed_at != state.claims[n].claimed_at end)

      if stamped?,
        do: commit_claims(state, claims, "claim times"),
        else: %{state | claims: claims}
    end

    defp deadline(seconds_left), do: DemoAdmission.now() + seconds_left * 1_000

    defp due?(claim), do: claim.deadline <= DemoAdmission.now()

    # The claims as they are now in memory, written. An unsynced rename may be
    # lost by a host crash; the owner is then fenced as for a fresh claim.
    defp commit_claims(state, claims, what) do
      case write_claims(state, claims) do
        :ok ->
          %{state | claims: claims}

        {:error, {:unsynced, reason}} ->
          fenced_line(what, reason)
          %{state | claims: claims, fenced: true}

        {:error, reason} ->
          Logger.error("demo slots #{what} not written: #{inspect(reason)}")
          %{state | claims: claims}
      end
    end

    defp fenced_line(what, reason) do
      line = "DEMO_SLOTS_FENCED #{what} #{inspect(reason)}"
      Logger.error(line)
      IO.puts(line)
    end

    defp ends_at(claim, state), do: claim.claimed_at + state.limits.lease_s

    # Row 819: end every slot whose lease is over. The files go first and the
    # claims commit second, so a slot is handed out again only once its old log
    # is gone; a crash in between leaves an expired claim without files, which
    # the next boot ends. A slot that cannot be cleared stays claimed and down,
    # and is left alone for a minute so requests cannot make the owner wait on it
    # again and again.
    defp end_slots(state) do
      case for {n, claim} <- state.claims, due?(claim), retry?(n, state), do: n do
        [] ->
          state

        due ->
          state = Enum.reduce(due, state, &stop_slot/2)
          cleared = Enum.filter(due, &(clear_slot(&1, state) == :ok))
          state = release_slots(cleared, state)
          %{state | retry_at: retry_at(due, state)}
      end
    end

    defp retry?(n, state),
      do: Map.get(state.retry_at, n, DemoAdmission.now()) <= DemoAdmission.now()

    defp retry_at(due, state) do
      later = DemoAdmission.now() + @end_retry_s * 1_000

      due
      |> Enum.filter(&is_map_key(state.claims, &1))
      |> Enum.reduce(Map.drop(state.retry_at, due), &Map.put(&2, &1, later))
    end

    defp stop_slot(n, state) do
      with {:ok, pid} <- Map.fetch(state.pids, n),
           do: DynamicSupervisor.terminate_child(DemoSlots.Instances, pid)

      %{state | pids: Map.delete(state.pids, n), pubs: Map.delete(state.pubs, n)}
    end

    # A relay writes under this lock and checks there that its holder is alive,
    # so once the lock is held here no write of the stopped holder can begin.
    # A file call already running when its worker was killed can finish later,
    # but only on a temp of its own name: the rename then finds it deleted.
    defp clear_slot(n, state) do
      dir = slot_dir(state, n)
      log_path = Path.join(dir, "log")

      case Durability.with_target_lock(log_path, fn -> remove_uncommitted(dir) end, retries: 3) do
        :ok ->
          :ok

        {:error, reason} ->
          Logger.error("demo slot #{DemoSlots.label(n)} not cleared: #{inspect(reason)}")
          :error
      end
    end

    defp release_slots([], state), do: state

    defp release_slots(cleared, state) do
      claims = Map.drop(state.claims, cleared)

      case write_claims(state, claims) do
        {:error, reason} when not is_tuple(reason) or elem(reason, 0) != :unsynced ->
          Logger.error("ended demo slots not written: #{inspect(reason)}")
          state

        written ->
          for n <- cleared do
            IO.puts("DEMO_SLOT_ENDED #{DemoSlots.label(n)}")
            DemoAdmission.telemetry(:slot, :ended)
          end

          case written do
            :ok ->
              %{state | claims: claims}

            {:error, {:unsynced, reason}} ->
              fenced_line("ended slots", reason)
              %{state | claims: claims, fenced: true}
          end
      end
    end

    # One timer for the next end, re-armed at least every hour; an end that
    # failed is tried again in a minute.
    defp arm(state) do
      if state.timer, do: Process.cancel_timer(state.timer)

      timer =
        case Enum.map(state.claims, &wait_ms(&1, state)) do
          [] -> nil
          waits -> Process.send_after(self(), :end_slots, min(Enum.min(waits), 3_600_000))
        end

      %{state | timer: timer}
    end

    # A slot can come due while a call is being answered; it is then ended next,
    # and only a slot whose end failed waits for its retry.
    defp wait_ms({n, claim}, state) do
      now = DemoAdmission.now()
      retry = Map.get(state.retry_at, n, now) - now
      Enum.max([claim.deadline - now, retry, 0])
    end

    # An owner restart under the slots supervisor finds the previous owner's
    # instances still running; stop them so every claimed slot is restored
    # from its log the same way as at boot.
    # The slot listeners bind base+1..base+slots only when a slot is claimed,
    # after its claim is durable. A range that overlaps another listener (the
    # relay's own instances, health or admit port) would then fail every such
    # claim with its key and slot spent, so the whole range is probed at boot.
    # This child starts after every other listener in the application.
    defp ports_free(%{base_port: 0}), do: :ok

    defp ports_free(%{base_port: base, limits: %{slots: slots}}) do
      Enum.reduce_while(1..slots//1, :ok, fn n, :ok ->
        case :gen_tcp.listen(base + n, [:binary, ip: {127, 0, 0, 1}, reuseaddr: true]) do
          {:ok, socket} ->
            :ok = :gen_tcp.close(socket)
            {:cont, :ok}

          {:error, _reason} ->
            {:halt, {:error, :slot_port_in_use}}
        end
      end)
    end

    defp stop_running_slots do
      for {_id, pid, _type, _modules} <- DynamicSupervisor.which_children(DemoSlots.Instances),
          is_pid(pid) do
        _ = DynamicSupervisor.terminate_child(DemoSlots.Instances, pid)
      end

      :ok
    end

    defp restore_slot({n, claim}, state) do
      # Judged here, not before the loop: restoring earlier slots takes time. An
      # ended slot whose files could not be cleared is not started again either.
      if due?(claim) do
        state
      else
        case start_slot(n, claim, state, :restart) do
          {:ok, pub, pid} ->
            running(state, n, pub, pid)

          {:error, reason} ->
            down(n, reason)
            state
        end
      end
    end

    defp running(state, n, pub, pid),
      do: %{state | pubs: Map.put(state.pubs, n, pub), pids: Map.put(state.pids, n, pid)}

    defp down(n, reason) do
      line = "DEMO_SLOT_DOWN #{DemoSlots.label(n)} #{inspect(reason)}"
      Logger.error(line)
      IO.puts(line)
      DemoAdmission.telemetry(:slot, :down)
    end

    defp slot_dir(state, n), do: Path.join(state.dir, "slot_" <> DemoSlots.label(n))
    defp realm(n), do: "relay-demo-slot-" <> DemoSlots.label(n)

    defp start_slot(n, claim, state, origin) do
      dir = slot_dir(state, n)
      log_path = Path.join(dir, "log")

      with :ok <- await_unregistered(n, 40),
           {:ok, identity, pub} <-
             Manifest.read_identity_file(Path.join(dir, "identity"), realm(n)),
           {:ok, %Log{replica: replica} = log} when replica == claim.replica <- restore(log_path),
           :ok <- slot_dir_synced(origin, dir, state),
           :ok <- restored_within_ceiling(log_path, log, state),
           {:ok, pid} <- start_instance(n, identity, log_path, claim.root, state) do
        {:ok, pub, pid}
      else
        {:ok, %Log{}} -> {:error, :replica_mismatch}
        {:error, reason} -> {:error, reason}
        other -> {:error, other}
      end
    end

    # On a restart the restore removes leftover `log.tmp.*` files from the
    # slot directory; that directory is synced before the slot serves, so a second crash
    # cannot bring a removed temp back beside a new one and grow the slot
    # past the pool's disk bound (row 684, Codex on #277). The sync runs on
    # every restart: after a failed sync the temp is already gone, so a
    # conditional sync would never be retried. A slot whose directory cannot
    # be synced stays down. A fresh claim skips it: write_slot synced the new
    # directory before claims.json was committed, and its empty log has no
    # leftover temps, so a late sync failure must not turn a committed claim
    # into a 503 (CodeRabbit on #289).
    defp slot_dir_synced(:claim, _dir, _state), do: :ok

    defp slot_dir_synced(:restart, dir, state) do
      case state.durability.sync_directory(dir) do
        :ok -> :ok
        {:error, _reason} -> {:error, :slot_dir_unsynced}
      end
    end

    # The boot preflight cannot count a log it fails to read; the log that is
    # actually installed is held to the same ceiling here, so only that slot
    # stays down (CodeRabbit on #277).
    defp restored_within_ceiling(log_path, log, state) do
      with {:ok, limits} <- ceiling_limits(state),
           {:ok, %File.Stat{size: size}} <- File.stat(log_path) do
        if size > limits.ceiling_bytes or entries(log) > limits.ceiling_ops,
          do: {:error, :slot_log_exceeds_ceiling},
          else: :ok
      else
        {:error, reason} -> {:error, {:log, reason}}
      end
    end

    # A dump that raises while decoding keeps its slot down, like any other
    # restore failure, instead of failing the owner's init.
    defp restore(path) do
      case Holder.restore_path(path) do
        {:ok, %Log{} = log} -> {:ok, log}
        {:error, reason} -> {:error, {:log, reason}}
      end
    rescue
      _error -> {:error, {:log, :invalid_log_structure}}
    end

    defp start_instance(n, identity, log_path, root, state) do
      opts = [
        instance: DemoSlots.instance(n),
        identity: identity,
        source: {:path, log_path},
        trusted_peers: %{DemoSlots.root_realm() => root},
        relay_realms: [DemoSlots.root_realm()],
        listener: [
          ip: {127, 0, 0, 1},
          port: if(state.base_port == 0, do: 0, else: state.base_port + n)
        ]
      ]

      spec = Elixir.Supervisor.child_spec({LatticeCarrierServer, opts}, restart: :temporary)

      case DynamicSupervisor.start_child(DemoSlots.Instances, spec) do
        {:ok, pid} -> {:ok, pid}
        {:error, reason} -> {:error, {:start, reason}}
      end
    end

    # A slot's holder name is released by the Registry shortly after its
    # process exits; a restore waits for it instead of failing as taken.
    defp await_unregistered(n, attempts) do
      cond do
        GenServer.whereis(Holder.via(DemoSlots.instance(n))) == nil ->
          :ok

        attempts == 0 ->
          {:error, :name_taken}

        true ->
          Process.sleep(25)
          await_unregistered(n, attempts - 1)
      end
    end

    # Every call first ends what is due, so an answer never waits for the timer.
    @impl GenServer
    def handle_call(request, _from, state) do
      {reply, state} = answer(request, end_slots(state))
      {:reply, reply, arm(state)}
    end

    @impl GenServer
    def handle_info(:end_slots, state), do: {:noreply, state |> end_slots() |> arm()}
    def handle_info(_message, state), do: {:noreply, state}

    defp answer({:claim, replica, root, product, source}, state) do
      {reply, state} = claim(replica, root, product, source, state)
      DemoAdmission.telemetry(:claim, outcome(reply))
      {reply, state}
    end

    defp answer({:route, n}, state), do: {route(n, state), state}
    defp answer({:lease, n, peer}, state), do: {lease(n, peer, state), state}
    defp answer(:status, state), do: {{map_size(state.claims), state.limits.slots}, state}

    # A claimed slot that is down has no key to compare, unless it is only
    # waiting to be cleared.
    defp lease(n, peer, state) do
      claim = Map.get(state.claims, n)

      cond do
        claim == nil or due?(claim) -> :ended
        not is_map_key(state.pubs, n) -> :unavailable
        state.pubs[n] == peer -> {:open, ends_at(claim, state)}
        true -> :ended
      end
    end

    defp outcome({:ok, _reply}), do: :claimed
    defp outcome({:error, {:rate_limited, _seconds}}), do: :rate_limited
    defp outcome({:error, reason}), do: reason

    defp claim(replica, root, product, source, state) do
      existing =
        Enum.find(state.claims, fn {_n, c} -> c.replica == replica and c.root == root end)

      cond do
        not DemoAdmission.admitted?(root) ->
          {{:error, :not_admitted}, state}

        existing != nil ->
          {n, _claim} = existing
          {idempotent(n, state), state}

        Enum.any?(state.claims, fn {_n, c} -> c.root == root end) ->
          {{:error, :key_claimed}, state}

        Enum.any?(state.claims, fn {_n, c} -> c.replica == replica end) ->
          {{:error, :replica_claimed}, state}

        true ->
          claim = %{replica: replica, root: root, product: product, source: source}

          lease = %{
            claimed_at: System.system_time(:second),
            deadline: deadline(state.limits.lease_s)
          }

          fresh(Map.merge(claim, lease), state)
      end
    end

    defp idempotent(n, state) do
      case route(n, state) do
        nil -> {:error, :unavailable}
        reply -> {:ok, reply}
      end
    end

    defp fresh(claim, state) do
      now = DemoAdmission.now()
      state = state |> refill(now) |> prune_sources(now)
      bucket = bucket(state, claim.source, now)

      cond do
        state.fenced ->
          {{:error, :unavailable}, state}

        free_slot(state) == nil ->
          {{:error, :full}, state}

        held(state, claim.source) >= state.limits.source_slots ->
          {{:error, :full}, state}

        bucket.tokens < 1 ->
          {{:error, {:rate_limited, source_retry_after_s(bucket, state.limits)}}, state}

        state.tokens < 1 ->
          {{:error, {:rate_limited, retry_after_s(state)}}, state}

        true ->
          commit(free_slot(state), claim, state)
      end
    end

    defp held(state, source),
      do: Enum.count(state.claims, fn {_n, c} -> c.source == source end)

    defp bucket(%{limits: limits, sources: sources}, source, now) do
      Map.get(sources, source, %{tokens: limits.source_claims_per_hour * 1.0, refilled_at: now})
    end

    # A source with a full bucket is the same as an unknown one.
    defp prune_sources(%{limits: %{source_claims_per_hour: rate}} = state, now) do
      sources =
        for {source, bucket} <- state.sources,
            elapsed = max(now - bucket.refilled_at, 0),
            tokens = min(rate * 1.0, bucket.tokens + elapsed * rate / 3_600_000),
            tokens < rate,
            into: %{},
            do: {source, %{tokens: tokens, refilled_at: now}}

      %{state | sources: sources}
    end

    defp source_retry_after_s(_bucket, %{source_claims_per_hour: 0}), do: 3_600

    defp source_retry_after_s(bucket, %{source_claims_per_hour: rate}),
      do: max(ceil((1 - bucket.tokens) * 3_600 / rate), 1)

    # One claim token, global and the source's, once the claim is on disk.
    defp spend(state, source) do
      bucket = bucket(state, source, DemoAdmission.now())
      sources = Map.put(state.sources, source, %{bucket | tokens: bucket.tokens - 1})
      %{state | tokens: state.tokens - 1, sources: sources}
    end

    defp free_slot(state),
      do: Enum.find(1..state.limits.slots//1, &(not Map.has_key?(state.claims, &1)))

    # Files first, then the claims commit, then the instance. A crash before
    # the commit leaves an uncommitted slot directory, which the next claim of
    # that slot overwrites (or, above a lowered slot count, the next boot
    # removes); a failed start after the commit leaves the slot
    # claimed and down. A directory sync that fails after the rename leaves
    # the commit ambiguous (a host crash may still lose it): the slot is held
    # claimed and down, and the owner refuses every further fresh claim until
    # the next boot re-reads claims.json, so no slot whose claim might be lost
    # is ever handed out.
    defp commit(n, claim, state) do
      claims = Map.put(state.claims, n, claim)

      with :ok <- write_slot(n, claim, state),
           :ok <- write_claims(state, claims) do
        state = spend(%{state | claims: claims}, claim.source)

        case start_slot(n, claim, state, :claim) do
          {:ok, pub, pid} ->
            state = running(state, n, pub, pid)
            {idempotent(n, state), state}

          {:error, reason} ->
            down(n, reason)
            {{:error, :unavailable}, state}
        end
      else
        {:error, {:unsynced, reason}} ->
          line = "DEMO_SLOTS_FENCED #{DemoSlots.label(n)} #{inspect(reason)}"
          Logger.error(line)
          IO.puts(line)
          down(n, {:unsynced, reason})

          {{:error, :unavailable}, spend(%{state | claims: claims, fenced: true}, claim.source)}

        {:error, reason} ->
          Logger.error("demo slot #{DemoSlots.label(n)} not written: #{inspect(reason)}")
          {{:error, :unavailable}, state}
      end
    end

    # Row 642: the empty log is checked against the slot ceiling like any
    # relay candidate before anything is written, so a ceiling below the
    # empty dump answers unavailable with no file written and no token spent.
    defp write_slot(n, claim, state) do
      dir = slot_dir(state, n)
      seed = :crypto.strong_rand_bytes(32)
      empty = Log.dump_bytes(Log.new(claim.replica))

      with :ok <- DemoAdmission.root_candidate_check(DemoSlots.instance(n), {byte_size(empty), 0}),
           :ok <- remove_uncommitted(dir),
           :ok <- File.mkdir(dir),
           :ok <- File.chmod(dir, 0o700),
           :ok <- private_write(Path.join(dir, "identity"), Base.encode16(seed, case: :lower)),
           :ok <- private_write(Path.join(dir, "log"), empty),
           # The identity and log entries live in the slot directory; sync it
           # before claims.json commits, so a committed claim never points at
           # a slot whose files a host crash dropped. A failure here is before
           # the commit and answers unavailable.
           :ok <- state.durability.sync_directory(dir) do
        :ok
      end
    end

    defp remove_uncommitted(dir) do
      case File.rm_rf(dir) do
        {:ok, _removed} -> :ok
        {:error, reason, _path} -> {:error, reason}
      end
    end

    defp private_write(path, bytes) do
      with {:ok, io} <- File.open(path, [:write, :exclusive, :binary, :raw]),
           :ok <- File.chmod(path, 0o600),
           :ok <- write_sync(io, bytes) do
        :ok
      end
    end

    defp write_sync(io, bytes) do
      with :ok <- :file.write(io, bytes), do: :file.sync(io)
    after
      :file.close(io)
    end

    defp write_claims(%{dir: dir, durability: durability}, claims) do
      path = Path.join(dir, @claims)

      entries =
        claims
        |> Enum.sort()
        |> Enum.map(fn {n, c} ->
          entry = %{
            "slot" => n,
            "replica" => c.replica,
            "root" => Base.encode64(c.root),
            "product" => Atom.to_string(c.product),
            "claimed_at" => c.claimed_at
          }

          if c.source, do: Map.put(entry, "source", Base.encode64(c.source)), else: entry
        end)

      json = Jason.encode!(%{"version" => 1, "claims" => entries})

      with {:ok, temp} <- Durability.secure_temp(path),
           :ok <- File.write(temp, json),
           :ok <- durability.sync_file(temp),
           :ok <- File.chmod(temp, 0o600),
           :ok <- durability.rename(temp, path) do
        # The rename is the commit, but only the directory sync makes it (and
        # the new slot directory's entry) durable; a failure here is reported
        # as unsynced and fences the owner. macOS syncs only under the
        # test-only approximation, the same stance as the slot holders.
        case durability.sync_directory(dir) do
          :ok -> :ok
          {:error, reason} -> {:error, {:unsynced, reason}}
        end
      else
        {:error, reason} ->
          _ = Durability.cleanup_orphaned_temps(path)
          {:error, reason}
      end
    end

    defp route(n, state) do
      with %{replica: replica, product: product} = claim <- Map.get(state.claims, n),
           {:ok, pub} <- Map.fetch(state.pubs, n),
           pid when is_pid(pid) <- GenServer.whereis(Holder.via(DemoSlots.instance(n))),
           {:ok, port} <- listen_port(n) do
        %{
          scaffolding: "demo",
          slot: n,
          product: Atom.to_string(product),
          replica: replica,
          url: url(n, port, state),
          peer_realm: realm(n),
          peer_pubkey: Base.encode64(pub),
          root_realm: DemoSlots.root_realm(),
          ends_at: ends_at(claim, state)
        }
      else
        _down -> nil
      end
    end

    # The holder starts before its listener and can outlive it. Ranch answers
    # status and port from its own records, which can name a listener with no
    # socket, so the socket itself is asked: the live acceptors supervisor
    # holds it (ranch 2.2). Anything unexpected is down.
    defp listen_port(n) do
      sup = :ranch_server.get_listener_sup(Listener.ref(DemoSlots.instance(n)))

      with {_id, acceptors, _type, _modules} when is_pid(acceptors) <-
             List.keyfind(:supervisor.which_children(sup), :ranch_acceptors_sup, 0),
           {:dictionary, dictionary} <- Process.info(acceptors, :dictionary),
           {:lsockets, [{_n, socket} | _]} <- List.keyfind(dictionary, :lsockets, 0),
           {:ok, port} <- :inet.port(socket) do
        {:ok, port}
      else
        _down -> :error
      end
    catch
      _kind, _reason -> :error
    end

    defp url(n, _port, %{public_origin: "https://" <> host}),
      do: "wss://#{host}/ws/slot/#{DemoSlots.label(n)}"

    defp url(_n, port, _state), do: "ws://127.0.0.1:#{port}/carrier"

    defp refill(%{limits: %{claims_per_hour: rate}} = state, now) do
      elapsed = max(now - state.refilled_at, 0)
      tokens = min(rate * 1.0, state.tokens + elapsed * rate / 3_600_000)
      %{state | tokens: tokens, refilled_at: now}
    end

    defp retry_after_s(%{limits: %{claims_per_hour: 0}}), do: 3_600

    defp retry_after_s(%{limits: %{claims_per_hour: rate}, tokens: tokens}) do
      max(ceil((1 - tokens) * 3_600 / rate), 1)
    end
  end

  defmodule Http do
    @moduledoc false

    alias LatticeCarrierServer.{DemoAdmission, DemoSlots, Source}

    @doc false
    def init(req, :claim) do
      req =
        if :cowboy_req.method(req) == "POST",
          do: post(req),
          else: :cowboy_req.reply(405, %{"allow" => "POST"}, "", req)

      {:ok, req, :claim}
    end

    def init(req, :lease) do
      req =
        if :cowboy_req.method(req) == "GET",
          do: lease(req),
          else: :cowboy_req.reply(405, %{"allow" => "GET"}, "", req)

      {:ok, req, :lease}
    end

    defp lease(req) do
      query = Map.new(:cowboy_req.parse_qs(req))

      with %{"slot" => slot, "peer" => peer} when is_binary(slot) and is_binary(peer) <- query,
           {n, ""} when n in 1..16 <- Integer.parse(slot),
           {:ok, <<_::256>> = key} <- Base.url_decode64(peer, padding: false) do
        case DemoSlots.lease(n, key) do
          {:open, ends_at} ->
            reply(req, 200, %{scaffolding: "demo", slot: n, state: "open", ends_at: ends_at})

          :ended ->
            reply(req, 200, %{scaffolding: "demo", slot: n, state: "ended"})

          :unavailable ->
            reply(req, 503, %{error: "unavailable"})
        end
      else
        _malformed -> reply(req, 400, %{error: "malformed"})
      end
    end

    defp post(req) do
      limit = DemoSlots.body_limit()

      case :cowboy_req.body_length(req) do
        length when is_integer(length) and length > limit ->
          refuse(req, 413, :too_large)

        _length ->
          case :cowboy_req.read_body(req, %{length: limit, period: 2_000}) do
            {:ok, body, req} when byte_size(body) <= limit -> decide(body, req)
            {_ok_or_more, _body, req} -> refuse(req, 413, :too_large)
          end
      end
    end

    defp decide(body, req) do
      with {:ok, %{"genesis" => frame} = decoded} when map_size(decoded) == 1 <-
             Jason.decode(body),
           {:ok, op, product} <- DemoSlots.check_genesis(frame) do
        claim(op, product, req)
      else
        {:error, reason} when reason in [:bad_genesis, :not_bound, :unsupported_family] ->
          refuse(req, 400, reason)

        _malformed ->
          refuse(req, 400, :malformed)
      end
    end

    defp claim(op, product, req) do
      case DemoSlots.claim(op, product, Source.of(req)) do
        {:ok, reply} ->
          reply(req, 200, reply)

        {:error, :not_admitted} ->
          reply(req, 403, %{error: "not_admitted"})

        {:error, reason} when reason in [:key_claimed, :replica_claimed] ->
          reply(req, 409, %{error: Atom.to_string(reason)})

        {:error, {:rate_limited, seconds}} ->
          reply(req, 429, %{error: "rate_limited"}, %{"retry-after" => Integer.to_string(seconds)})

        {:error, reason} when reason in [:full, :unavailable] ->
          reply(req, 503, %{error: Atom.to_string(reason)})
      end
    end

    defp refuse(req, status, reason) do
      DemoAdmission.telemetry(:claim, reason)
      reply(req, status, %{error: Atom.to_string(reason)})
    end

    defp reply(req, status, body, headers \\ %{}) do
      :cowboy_req.reply(
        status,
        Map.merge(
          %{"content-type" => "application/json", "cache-control" => "no-store"},
          headers
        ),
        Jason.encode!(body),
        req
      )
    end
  end
end
