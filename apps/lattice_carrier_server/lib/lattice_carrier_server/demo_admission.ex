defmodule LatticeCarrierServer.DemoAdmission do
  @moduledoc """
  Demo scaffolding only (row 621): a runtime admit path that lets a key the
  manifest does not list read, and relay already-signed operations to, the
  Treehouse instances of a local demo relay.

  It is off unless `:lattice_carrier_server, :demo_admission` is set, and the
  only thing that sets it is `scripts/demo_relay_node.exs`. Nothing in `lib`,
  `config` or the manifest enables it, and `LatticeCarrierServer.Application`
  refuses to boot with it inside a release, with an operator root, or without
  a manifest.

  Modelled on `LatticeCarrierServer.ProbeRealm`: a named public ETS table owned
  by a supervised process, public keys only, nothing persisted. A row is
  `{realm, pubkey, expires_at_ms, bytes_used, admission}` where the realm is
  derived from the key (`"demo-key-" <> base64url(pubkey)`), so the realm label
  alone names exactly one key and the session challenge still proves possession
  of it. `admission` is unique per row: a session is bound to the row that
  authenticated it, so re-admitting the key after expiry or after an owner
  restart never revives an older socket.

  The configured scope is read from the application env, not the table: while
  the table is missing (before the owner starts, or across an owner restart) a
  scoped instance refuses every relay as `read_only` instead of falling back to
  the unbounded path.

  Admission is a speed bump, not a security control. Anyone who can reach the
  loopback admit endpoint can admit a key. The relay operator can read every
  stored operation and can withhold any of them; admitted keys gain no
  semantic authority, and operations from non-members are stored, served, and
  quarantined by readers (`no_capability`).

  Bounds (unmeasured on any hosted machine):

    * 1,024 live rows, 10 new rows per minute (the bucket starts full, so
      also a burst of 10), 24 hours per row from first admission; re-posting
      a live key is idempotent and free. These rows live in memory only.
    * Per source (row 703, `LatticeCarrierServer.Source`), checked before the
      global bounds so that a refusal spends nothing: a burst of 8 new rows
      refilled at 8 per minute, and 48 live rows. A direct caller with no
      request is the source `:local`. Each may be configured up to the global
      default, which is also its value when no `:source_header` is set.
    * 32 KiB of accepted durable log growth per row; exhaustion is
      `read_only`, never `rate_limited`. Before the write the Holder measures
      the exact bytes the candidate would persist and refuses a relay whose
      growth would take the row past its budget. Each scoped Holder checks
      the row independently and charges only after persistence, so
      concurrent relays on different scoped logs may each spend up to the
      budget against the same stale charge: the worst case per row is the
      budget times the number of scoped instances: with the two Treehouse
      instances and 16 demo slots (row 623), 32 KiB x 18 = 576 KiB per row.
    * Admitted cutoff: every admitted (non-manifest) realm is refused
      `read_only` when the candidate log would exceed 4 MiB or 1,000
      entries. Configuration may only lower the cutoff, and it is always
      clamped to at most half the ceiling, so the manifest realms keep a
      reserve of at least half the log for themselves. The check is on the
      candidate's exact bytes and relays on one log are serialized by its
      Holder, so the admitted class never passes the cutoff.
    * While admission is enabled, every relay on a scoped instance, whatever
      its realm, is refused `read_only` once the log file is at least 8 MiB
      or holds at least 2,000 entries (served operations plus structurally
      quarantined ones). On the shared Treehouse logs this check runs
      before the write only, so a manifest realm may pass the ceiling by
      one op's durable growth.

  Demo slot instances (`LatticeCarrierServer.DemoSlots`, row 623) are scoped
  too, but carry lower per-slot limits (row 642, `limits_for/1`): a 512 KiB
  / 500-entry ceiling and a 256 KiB / 250-entry admitted cutoff, each the
  smaller of the slot limit and the shared limit above, with the cutoff
  re-clamped to half the ceiling. On a slot the ceiling is a hard cap for
  every realm: the slot root (`"demo-slot-root"`, its manifest-realm class)
  is also checked against the exact candidate before the write
  (`root_candidate_check/2`), so a relay never carries a slot log past its
  ceiling; claim creation and slot restore are checked by `DemoSlots`. The
  per-row budget stays global, so the 576 KiB worst case per row holds.

  Both log bounds are measured from the log itself, so they survive restarts;
  once one is reached the reset is an operator snapshot restore or wipe. The
  cutoff protects the manifest realms only from admitted keys: anyone holding
  a manifest relay key can still spend the reserve.
  """

  alias Lattice.Carrier.Telemetry
  alias LatticeCarrierServer.{DemoSlots, Holder, Runtime}

  @prefix "demo-key-"
  @table __MODULE__
  @owner __MODULE__.Owner

  @defaults %{
    ttl_ms: 24 * 60 * 60 * 1_000,
    max_keys: 1_024,
    admits_per_minute: 10,
    key_budget_bytes: 32 * 1_024,
    ceiling_bytes: 8 * 1_024 * 1_024,
    ceiling_ops: 2_000,
    admitted_cutoff_bytes: 4 * 1_024 * 1_024,
    admitted_cutoff_ops: 1_000
  }

  # Row 703: per-source bounds. Each may be configured up to the matching
  # global default, so it may also be raised from its own default.
  @source_defaults %{source_admits_burst: 8, source_admits_per_minute: 8, source_live_keys: 48}
  @source_caps %{
    source_admits_burst: @defaults.admits_per_minute,
    source_admits_per_minute: @defaults.admits_per_minute,
    source_live_keys: @defaults.max_keys
  }

  @type admitted :: %{
          realm: String.t(),
          expires_in_s: non_neg_integer(),
          budget_left_bytes: non_neg_integer()
        }

  @doc "The reserved realm prefix of every admitted key."
  @spec prefix() :: String.t()
  def prefix, do: @prefix

  @doc false
  @spec table() :: atom()
  def table, do: @table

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

  @doc "The realm an admitted key must authenticate under."
  @spec realm_for(<<_::256>>) :: String.t()
  def realm_for(<<_::256>> = pubkey), do: @prefix <> Base.url_encode64(pubkey, padding: false)

  @doc "The bound admit port, or nil when admission is not running."
  @spec port() :: :inet.port_number() | nil
  def port do
    :ranch.get_port({__MODULE__, :http})
  catch
    _kind, _reason -> nil
  end

  @doc "Child specs for the application supervisor; [] unless admission is configured."
  @spec child_specs() :: [Elixir.Supervisor.child_spec()]
  def child_specs do
    case Application.get_env(:lattice_carrier_server, :demo_admission) do
      nil -> []
      config -> [{__MODULE__.Supervisor, config}]
    end
  end

  @doc """
  True when admission is running and covers this instance. A demo slot
  instance (row 623) is scoped whenever slots and admission are both
  configured; both are read from the application env only, so a slot stays
  scoped (and fails closed) while either owner restarts.
  """
  @spec scoped?(term()) :: boolean()
  def scoped?({:demo_slot, n}) when is_integer(n) do
    DemoSlots.enabled?() and
      is_list(Application.get_env(:lattice_carrier_server, :demo_admission))
  end

  def scoped?(instance) do
    case Application.get_env(:lattice_carrier_server, :demo_admission) do
      config when is_list(config) ->
        case Keyword.get(config, :instances) do
          names when is_list(names) -> instance in names
          _other -> false
        end

      _other ->
        false
    end
  rescue
    _error -> false
  end

  @doc """
  The live row for a demo realm on a scoped instance. Fails closed: no table,
  an instance out of scope, a realm without the prefix, or an expired row is a
  miss.
  """
  @spec lookup(term(), term()) :: {:ok, <<_::256>>, integer(), integer()} | :error
  def lookup(instance, realm) when is_binary(realm) do
    with true <- String.starts_with?(realm, @prefix),
         true <- scoped?(instance),
         [{^realm, pubkey, expires_at, _bytes, admission}] <-
           safe(fn -> :ets.lookup(@table, realm) end),
         true <- expires_at > now() do
      {:ok, pubkey, expires_at, admission}
    else
      _miss -> :error
    end
  end

  def lookup(_instance, _realm), do: :error

  @doc """
  True while `pubkey` holds a live admission row, whatever the instance scope.
  Fails closed: no table or an expired row is false.
  """
  @spec admitted?(term()) :: boolean()
  def admitted?(<<_::256>> = pubkey) do
    realm = realm_for(pubkey)

    case safe(fn -> :ets.lookup(@table, realm) end) do
      [{^realm, ^pubkey, expires_at, _bytes, _admission}] -> expires_at > now()
      _miss -> false
    end
  end

  def admitted?(_pubkey), do: false

  @doc "True while the exact row a session authenticated against is live."
  @spec live?(term(), term(), integer()) :: boolean()
  def live?(instance, realm, admission),
    do: match?({:ok, _pubkey, _expires_at, ^admission}, lookup(instance, realm))

  @doc """
  Decide one relay on a scoped instance before it is delivered. The ceiling
  applies to every realm; a non-manifest realm is also refused at the
  admitted cutoff (`:admitted_cutoff`), and must hold a live row with
  budget left, and that row must be `session_admission`, the exact row the
  relaying session authenticated against; a replacement row (re-admission
  after expiry, or an owner restart) is `:expired`. A demo realm's success
  carries that admission, so the growth is charged to that row only
  (`charge/3`); a manifest realm's success carries `nil`. This is the check
  on the current log against `limits_for(instance)`; an admitted relay must
  then also pass `candidate_check/5`, and a slot root `root_candidate_check/2`,
  on the candidate it would persist.
  """
  @spec relay_check(
          term(),
          term(),
          boolean(),
          integer() | nil,
          {non_neg_integer(), non_neg_integer()}
        ) ::
          {:ok, integer() | nil}
          | {:error, :admitted_cutoff | :ceiling | :expired | :key_budget | :not_admitted}
  def relay_check(instance, realm, manifest_relay?, session_admission, {log_bytes, op_count}) do
    limits = limits_for(instance)

    cond do
      limits == nil ->
        {:error, :not_admitted}

      log_bytes >= limits.ceiling_bytes or op_count >= limits.ceiling_ops ->
        {:error, :ceiling}

      manifest_relay? ->
        {:ok, nil}

      not (is_binary(realm) and String.starts_with?(realm, @prefix)) ->
        {:error, :not_admitted}

      not is_integer(session_admission) ->
        {:error, :expired}

      log_bytes >= limits.admitted_cutoff_bytes or op_count >= limits.admitted_cutoff_ops ->
        {:error, :admitted_cutoff}

      true ->
        demo_relay_check(instance, realm, session_admission, limits)
    end
  end

  defp demo_relay_check(instance, realm, admission, limits) do
    with {:ok, _pubkey, _expires_at, ^admission} <- lookup(instance, realm),
         [{^realm, _pubkey, _expires_at, used, ^admission}] <-
           safe(fn -> :ets.lookup(@table, realm) end) do
      if used >= limits.key_budget_bytes, do: {:error, :key_budget}, else: {:ok, admission}
    else
      _miss -> {:error, :expired}
    end
  end

  @doc """
  Decide an admitted relay against the candidate log it would persist, after
  `relay_check/5` passed and before anything is written. `after_bytes` is the
  exact size of the candidate's dump and `after_ops` its served plus
  quarantined entries. The candidate may reach but never pass the admitted
  cutoff of `limits_for(instance)`, and the row's charged growth plus
  `after_bytes - before_bytes` may reach but never pass the key budget; the
  row must still be `admission`.
  """
  @spec candidate_check(
          term(),
          term(),
          integer(),
          non_neg_integer(),
          {non_neg_integer(), non_neg_integer()}
        ) :: :ok | {:error, :admitted_cutoff | :expired | :key_budget | :not_admitted}
  def candidate_check(instance, realm, admission, before_bytes, {after_bytes, after_ops}) do
    limits = limits_for(instance)

    cond do
      limits == nil ->
        {:error, :not_admitted}

      after_bytes > limits.admitted_cutoff_bytes or after_ops > limits.admitted_cutoff_ops ->
        {:error, :admitted_cutoff}

      true ->
        case safe(fn -> :ets.lookup(@table, realm) end) do
          [{^realm, _pubkey, _expires_at, used, ^admission}] ->
            if used + max(after_bytes - before_bytes, 0) > limits.key_budget_bytes,
              do: {:error, :key_budget},
              else: :ok

          _miss ->
            {:error, :expired}
        end
    end
  end

  @doc """
  Decide a manifest-realm relay against the candidate log it would persist
  (row 642). On a demo slot the candidate may reach but never pass the slot
  ceiling, so the slot root's log is hard-capped; missing limits fail closed
  (`:not_admitted`). Every other instance returns `:ok`: the shared Treehouse
  logs keep their pre-write-only ceiling.
  """
  @spec root_candidate_check(term(), {non_neg_integer(), non_neg_integer()}) ::
          :ok | {:error, :ceiling | :not_admitted}
  def root_candidate_check({:demo_slot, _n} = instance, {after_bytes, after_ops}) do
    case limits_for(instance) do
      nil ->
        {:error, :not_admitted}

      limits when after_bytes > limits.ceiling_bytes or after_ops > limits.ceiling_ops ->
        {:error, :ceiling}

      _limits ->
        :ok
    end
  end

  def root_candidate_check(_instance, _candidate), do: :ok

  @doc """
  Charge accepted durable growth to the exact row a relay was checked against.
  A vanished table, a vanished row, or a row replaced by a later admission (an
  owner restart or a re-admission while the write was in flight) is not
  charged: the growth is never carried over to a fresh row.
  """
  @spec charge(term(), term(), non_neg_integer()) :: :ok
  def charge(realm, admission, bytes)
      when is_binary(realm) and is_integer(admission) and is_integer(bytes) and bytes >= 0 do
    # select_replace is atomic per object, so concurrent charges from the
    # holders of two scoped instances never lose an update.
    spec = [
      {{realm, :"$1", :"$2", :"$3", admission}, [],
       [{{realm, :"$1", :"$2", {:+, :"$3", bytes}, admission}}]}
    ]

    _ = safe(fn -> :ets.select_replace(@table, spec) end)
    :ok
  end

  def charge(_realm, _admission, _bytes), do: :ok

  @doc """
  Admit a public key, or return the live row for it unchanged. `source` is the
  requester's `LatticeCarrierServer.Source` key, whose own bounds are checked
  before the global ones.
  """
  @spec admit(binary(), LatticeCarrierServer.Source.t() | :local) ::
          {:ok, admitted()}
          | {:error, :key_in_use | :full | :unavailable | {:rate_limited, pos_integer()}}
  def admit(<<_::256>> = pubkey, source \\ :local) do
    GenServer.call(@owner, {:admit, pubkey, source})
  catch
    :exit, _reason -> {:error, :unavailable}
  end

  @doc false
  @spec telemetry(atom(), atom()) :: :ok
  def telemetry(stage, outcome) do
    Telemetry.execute([:lattice, :carrier, :demo_admission], %{}, %{
      stage: stage,
      outcome: outcome
    })
  catch
    _kind, _reason -> :ok
  end

  @doc false
  @spec limits() :: map() | nil
  def limits do
    case safe(fn -> :ets.lookup(@table, :limits) end) do
      [{:limits, limits}] -> limits
      _other -> nil
    end
  end

  @slot_keys [:ceiling_bytes, :ceiling_ops, :admitted_cutoff_bytes, :admitted_cutoff_ops]

  @doc """
  The effective log limits for one instance. A demo slot (row 642) takes the
  per-field minimum of the shared limits and `DemoSlots.log_limits/0`, with
  the admitted cutoff re-clamped to half the ceiling; it is nil when either
  is missing or invalid, so the slot fails closed. Any other instance gets
  the shared `limits/0`.
  """
  @spec limits_for(term()) :: map() | nil
  def limits_for({:demo_slot, _n}) do
    with %{} = shared <- limits(),
         %{} = slot <- DemoSlots.log_limits() do
      shared
      |> Map.merge(Map.take(slot, @slot_keys), fn _key, a, b -> min(a, b) end)
      |> DemoSlots.clamp_cutoff()
    else
      _missing -> nil
    end
  end

  def limits_for(_instance), do: limits()

  @doc false
  @spec now() :: integer()
  def now, do: System.monotonic_time(:millisecond)

  @doc false
  @spec safe((-> term())) :: term()
  def safe(fun) do
    fun.()
  rescue
    ArgumentError -> nil
  end

  @doc false
  @spec parse_config(term()) :: {:ok, map()} | :error
  def parse_config(config) when is_list(config) do
    with true <- Keyword.keyword?(config),
         {:ok, instances} <- Keyword.fetch(config, :instances),
         true <- is_list(instances) and instances != [],
         true <- Enum.all?(instances, &(is_binary(&1) and &1 != "")),
         {:ok, port} <- Keyword.fetch(config, :port),
         true <- is_integer(port) and port in 0..65_535,
         {:ok, limits} <- parse_limits(config) do
      {:ok, %{instances: Enum.uniq(instances), port: port, limits: limits}}
    else
      _invalid -> :error
    end
  end

  def parse_config(_config), do: :error

  # Overrides may only lower a default, never raise it. The admitted cutoff is
  # then clamped to half the effective ceiling, so lowering the ceiling alone
  # never erases the manifest realms' reserve.
  defp parse_limits(config) do
    allowed = Map.keys(defaults()) ++ [:instances, :port]

    if Enum.all?(Keyword.keys(config), &(&1 in allowed)) do
      defaults()
      |> Enum.reduce_while({:ok, %{}}, fn {key, default}, {:ok, acc} ->
        case Keyword.get(config, key, default) do
          value when is_integer(value) and value >= 0 ->
            {:cont, {:ok, Map.put(acc, key, min(value, Map.get(@source_caps, key, default)))}}

          _invalid ->
            {:halt, :error}
        end
      end)
      |> clamp_cutoff()
    else
      :error
    end
  end

  defp clamp_cutoff({:ok, limits}) do
    {:ok,
     %{
       limits
       | admitted_cutoff_bytes: min(limits.admitted_cutoff_bytes, div(limits.ceiling_bytes, 2)),
         admitted_cutoff_ops: min(limits.admitted_cutoff_ops, div(limits.ceiling_ops, 2))
     }}
  end

  defp clamp_cutoff(:error), do: :error

  @doc false
  @spec validate_scope([String.t()]) :: :ok | {:error, term()}
  def validate_scope(instances) do
    deployment = Runtime.deployment()
    views = Runtime.instance_views()

    with :ok <- realms_free(views) do
      Enum.reduce_while(instances, :ok, fn name, :ok ->
        case validate_instance(deployment, name) do
          :ok -> {:cont, :ok}
          error -> {:halt, error}
        end
      end)
    end
  end

  defp realms_free(views) do
    collides? =
      Enum.any?(views, fn view ->
        String.starts_with?(view.realm, @prefix) or
          Enum.any?(Map.keys(view.trusted_peers), &String.starts_with?(&1, @prefix))
      end)

    if collides?, do: {:error, :realm_collision}, else: :ok
  end

  defp validate_instance(%{instances: instances}, name) do
    case Enum.find(instances, &(&1.name == name)) do
      nil -> {:error, {:unknown_instance, name}}
      %{relay_enabled?: false} -> {:error, {:not_relay_enabled, name}}
      _instance -> treehouse_replica(name)
    end
  end

  defp validate_instance(_deployment, name), do: {:error, {:unknown_instance, name}}

  defp treehouse_replica(name) do
    {_identity, replica} = Holder.session_context(Holder.via(name))

    if String.starts_with?(replica, "replica:treehouse:"),
      do: :ok,
      else: {:error, {:not_treehouse, name}}
  catch
    :exit, _reason -> {:error, {:unknown_instance, name}}
  end

  @doc false
  @spec key_in_use?(binary()) :: boolean()
  def key_in_use?(pubkey) do
    Enum.any?(Runtime.instance_views(), fn view ->
      view.pub == pubkey or pubkey in Map.values(view.trusted_peers)
    end)
  end

  defmodule Supervisor do
    @moduledoc false
    use Elixir.Supervisor

    alias LatticeCarrierServer.DemoAdmission

    @spec start_link(term()) :: Elixir.Supervisor.on_start()
    def start_link(config),
      do: Elixir.Supervisor.start_link(__MODULE__, config, name: __MODULE__)

    @impl Elixir.Supervisor
    def init(config) do
      port =
        case DemoAdmission.parse_config(config) do
          {:ok, %{port: port}} -> port
          :error -> 0
        end

      # rest_for_one: the listener never runs without the table.
      Elixir.Supervisor.init(
        [{DemoAdmission.Owner, config}, DemoAdmission.Http.child_spec(port)],
        strategy: :rest_for_one
      )
    end
  end

  defmodule Owner do
    @moduledoc false
    use GenServer

    alias LatticeCarrierServer.DemoAdmission

    @spec start_link(term()) :: GenServer.on_start()
    def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

    @impl GenServer
    def init(config) do
      with {:ok, parsed} <- parse(config),
           :ok <- DemoAdmission.validate_scope(parsed.instances) do
        table =
          :ets.new(DemoAdmission.table(), [
            :named_table,
            :public,
            :set,
            read_concurrency: true,
            write_concurrency: true
          ])

        :ets.insert(table, {:limits, parsed.limits})

        {:ok,
         %{
           limits: parsed.limits,
           tokens: parsed.limits.admits_per_minute * 1.0,
           refilled_at: DemoAdmission.now(),
           # source => %{tokens, refilled_at, expiries of its live rows}
           sources: %{}
         }}
      else
        {:error, reason} -> {:stop, {:demo_admission_refused, reason}}
      end
    end

    defp parse(config) do
      case DemoAdmission.parse_config(config) do
        {:ok, parsed} -> {:ok, parsed}
        :error -> {:error, :invalid_config}
      end
    end

    @impl GenServer
    def handle_call({:admit, pubkey, source}, _from, state) do
      {reply, state} = admit(pubkey, source, state)
      DemoAdmission.telemetry(:admit, outcome(reply))
      {:reply, reply, state}
    end

    defp outcome({:ok, _admitted}), do: :admitted
    defp outcome({:error, {:rate_limited, _seconds}}), do: :rate_limited
    defp outcome({:error, reason}), do: reason

    defp admit(pubkey, source, state) do
      realm = DemoAdmission.realm_for(pubkey)
      now = DemoAdmission.now()
      table = DemoAdmission.table()

      cond do
        DemoAdmission.key_in_use?(pubkey) ->
          {{:error, :key_in_use}, state}

        match?([{_, ^pubkey, expires_at, _, _}] when expires_at > now, :ets.lookup(table, realm)) ->
          [{^realm, ^pubkey, expires_at, used, _admission}] = :ets.lookup(table, realm)
          {{:ok, admitted(realm, expires_at, used, now, state.limits)}, state}

        true ->
          sweep(table, now)
          fresh(realm, pubkey, source, now, table, state)
      end
    end

    defp fresh(realm, pubkey, source, now, table, state) do
      state = state |> refill(now) |> prune_sources(now)
      bucket = bucket(state, source, now)

      live =
        :ets.select_count(table, [{{:"$1", :_, :_, :_, :_}, [{:is_binary, :"$1"}], [true]}])

      cond do
        live >= state.limits.max_keys ->
          {{:error, :full}, state}

        length(bucket.expiries) >= state.limits.source_live_keys ->
          {{:error, {:rate_limited, until_expiry_s(bucket, now)}}, state}

        bucket.tokens < 1 ->
          {{:error, {:rate_limited, source_retry_after_s(bucket, state.limits)}}, state}

        state.tokens < 1 ->
          {{:error, {:rate_limited, retry_after_s(state)}}, state}

        true ->
          expires_at = now + state.limits.ttl_ms
          admission = System.unique_integer([:positive, :monotonic])
          :ets.insert(table, {realm, pubkey, expires_at, 0, admission})

          bucket = %{
            bucket
            | tokens: bucket.tokens - 1,
              expiries: [expires_at | bucket.expiries]
          }

          {{:ok, admitted(realm, expires_at, 0, now, state.limits)},
           %{state | tokens: state.tokens - 1, sources: Map.put(state.sources, source, bucket)}}
      end
    end

    # A source is remembered only after a successful admit. One with no live
    # row and a full bucket is the same as an unknown one, so it is dropped.
    defp prune_sources(%{limits: limits} = state, now) do
      sources =
        for {source, bucket} <- state.sources,
            bucket = refill_source(bucket, limits, now),
            bucket.expiries != [] or bucket.tokens < limits.source_admits_burst,
            into: %{},
            do: {source, bucket}

      %{state | sources: sources}
    end

    defp bucket(%{limits: limits, sources: sources}, source, now) do
      Map.get(sources, source, %{
        tokens: limits.source_admits_burst * 1.0,
        refilled_at: now,
        expiries: []
      })
    end

    defp refill_source(bucket, limits, now) do
      elapsed = max(now - bucket.refilled_at, 0)
      refilled = bucket.tokens + elapsed * limits.source_admits_per_minute / 60_000

      %{
        tokens: min(limits.source_admits_burst * 1.0, refilled),
        refilled_at: now,
        expiries: Enum.filter(bucket.expiries, &(&1 > now))
      }
    end

    defp until_expiry_s(%{expiries: []}, _now), do: 60
    defp until_expiry_s(%{expiries: expiries}, now), do: ceil_s(Enum.min(expiries) - now)

    defp ceil_s(ms), do: max(div(ms + 999, 1_000), 1)

    defp source_retry_after_s(_bucket, %{source_admits_per_minute: 0}), do: 60

    defp source_retry_after_s(bucket, %{source_admits_per_minute: rate}),
      do: max(ceil((1 - bucket.tokens) * 60 / rate), 1)

    defp admitted(realm, expires_at, used, now, limits) do
      %{
        realm: realm,
        expires_in_s: div(max(expires_at - now, 0), 1_000),
        budget_left_bytes: max(limits.key_budget_bytes - used, 0)
      }
    end

    defp sweep(table, now) do
      :ets.select_delete(table, [
        {{:"$1", :_, :"$2", :_, :_}, [{:is_binary, :"$1"}, {:"=<", :"$2", now}], [true]}
      ])
    end

    defp refill(%{limits: %{admits_per_minute: rate}} = state, now) do
      elapsed = max(now - state.refilled_at, 0)
      tokens = min(rate * 1.0, state.tokens + elapsed * rate / 60_000)
      %{state | tokens: tokens, refilled_at: now}
    end

    defp retry_after_s(%{limits: %{admits_per_minute: 0}}), do: 60

    defp retry_after_s(%{limits: %{admits_per_minute: rate}, tokens: tokens}) do
      max(ceil((1 - tokens) * 60 / rate), 1)
    end
  end

  defmodule Http do
    @moduledoc false

    alias LatticeCarrierServer.{DemoAdmission, DemoSlots, SocketOpts, Source}

    @body_limit 256

    @spec child_spec(:inet.port_number()) :: Elixir.Supervisor.child_spec()
    def child_spec(port) do
      # The slot claim route (row 623) exists only while demo slots are configured.
      slots? = DemoSlots.enabled?()

      routes =
        [{"/demo/admit", __MODULE__, :admit}] ++
          if slots?,
            do: [
              {"/demo/slots/claim", DemoSlots.Http, :claim},
              {"/demo/slots/lease", DemoSlots.Http, :lease}
            ],
            else: []

      dispatch = :cowboy_router.compile([{:_, routes}])

      transport_opts = %{
        max_connections: 64,
        socket_opts: SocketOpts.build({127, 0, 0, 1}, port)
      }

      protocol_opts = %{
        env: %{dispatch: dispatch},
        # A claim writes files and starts a slot instance before it replies.
        idle_timeout: if(slots?, do: 60_000, else: 5_000),
        max_header_name_length: 64,
        max_header_value_length: 4_096,
        max_headers: 64,
        max_request_line_length: 2_048,
        request_timeout: 5_000
      }

      :ranch.child_spec(
        {DemoAdmission, :http},
        :ranch_tcp,
        transport_opts,
        :cowboy_clear,
        protocol_opts
      )
    end

    @doc false
    def init(req, :admit) do
      req =
        if :cowboy_req.method(req) == "POST",
          do: post(req),
          else: :cowboy_req.reply(405, %{"allow" => "POST"}, "", req)

      {:ok, req, :admit}
    end

    defp post(req) do
      case :cowboy_req.body_length(req) do
        length when is_integer(length) and length > @body_limit ->
          reply(req, 413, %{error: "too_large"})

        _length ->
          case :cowboy_req.read_body(req, %{length: @body_limit, period: 2_000}) do
            {:ok, body, req} when byte_size(body) <= @body_limit -> decide(body, req)
            {_ok_or_more, _body, req} -> reply(req, 413, %{error: "too_large"})
          end
      end
    end

    defp decide(body, req) do
      with {:ok, %{"pubkey" => encoded} = decoded} when map_size(decoded) == 1 <-
             Jason.decode(body),
           true <- is_binary(encoded),
           {:ok, <<_::256>> = pubkey} <- Base.decode64(encoded) do
        admit(pubkey, req)
      else
        _malformed ->
          DemoAdmission.telemetry(:admit, :malformed)
          reply(req, 400, %{error: "malformed"})
      end
    end

    defp admit(pubkey, req) do
      case DemoAdmission.admit(pubkey, Source.of(req)) do
        {:ok, admitted} ->
          reply(req, 200, Map.put(admitted, :scaffolding, "demo"))

        {:error, :key_in_use} ->
          reply(req, 409, %{error: "key_in_use"})

        {:error, {:rate_limited, seconds}} ->
          reply(req, 429, %{error: "rate_limited"}, %{"retry-after" => Integer.to_string(seconds)})

        {:error, :full} ->
          reply(req, 503, %{error: "full"})

        {:error, :unavailable} ->
          reply(req, 503, %{error: "unavailable"})
      end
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
