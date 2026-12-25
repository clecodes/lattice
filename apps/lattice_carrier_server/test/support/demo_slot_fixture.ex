defmodule LatticeCarrierServer.DemoSlotFixture do
  @moduledoc false
  # Row 623 (demo scaffolding): disposable keys, bounded Space and Thread op
  # builders with `Lattice.Sim` as the oracle, and helpers that spawn the demo
  # relay script as a separate BEAM OS process.

  import ExUnit.Assertions
  import ExUnit.Callbacks

  alias Lattice.{Identity, Log, Op, Sim}
  alias Treehouse.{Invitation, Space, Thread}

  @demo_script Path.expand("../../../../scripts/demo_relay_node.exs", __DIR__)

  def demo_script, do: @demo_script

  def disposable do
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519)
    %Identity{realm_id: demo_realm(pub), pub: pub, priv: priv}
  end

  # Kept literal so a change to the server derivation fails the tests.
  def demo_realm(pub), do: "demo-key-" <> Base.url_encode64(pub, padding: false)

  def nonce, do: :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)

  @doc "A bounded Space prepared by `identity`, with its genesis split out."
  def space_genesis(identity) do
    {:ok, prepared} =
      Space.prepare_bounded_creation(identity, "replica:treehouse:space:" <> nonce(), "Demo")

    [genesis, _name] = prepared.pending
    Map.put(prepared, :genesis, genesis)
  end

  @doc "A bounded Thread built with Sim under fresh keys: root `t`, joiner `j`, stranger `s`."
  def thread_oracle(t, j, s) do
    name = "replica:treehouse:thread:" <> nonce() <> "#authority:bounded-continuation-v1"
    sim = Sim.new(Thread, name, ["creator", "joiner", "stranger"], seed: "slot")

    sim = %{
      sim
      | realms: %{
          "creator" => %{t | realm_id: "creator"},
          "joiner" => %{j | realm_id: "joiner"},
          "stranger" => %{s | realm_id: "stranger"}
        }
    }

    {sim, genesis} = Sim.create_replica(sim, "creator")
    {sim, create} = Sim.command(sim, "creator", :create_thread, ["Demo thread"])
    {sim, delegation} = Sim.grant(sim, "creator", "joiner", ops: [:post])
    sim = Sim.sync_all(sim)
    grant = Enum.find(Map.values(Sim.log(sim, "creator").ops), &match?({:grant, _}, &1.body))
    {sim, post} = Sim.command(sim, "joiner", :post, ["joined"], cap: delegation.id)
    sim = Sim.sync_all(sim)
    {sim, stranger_post} = Sim.command(sim, "stranger", :post, ["uninvited"], cap: :none)
    sim = Sim.sync_all(sim)

    %{
      replica: sim.replica,
      genesis: genesis,
      root_ops: [genesis, create, grant],
      post: post,
      stranger_post: stranger_post,
      sim_verdicts: %{
        post.id => Sim.quarantined(sim, "creator", post.id),
        stranger_post.id => Sim.quarantined(sim, "creator", stranger_post.id)
      }
    }
  end

  @doc "The Space root lists the Thread, invites `j` and admits `j` with `j`'s own acceptance."
  def space_join_ops(a, j, prepared, thread_replica) do
    {:genesis, delegation, _} = prepared.genesis.body
    log = Enum.reduce(prepared.pending, Log.new(prepared.replica), &Log.append!(&2, &1))
    member = Base.encode64(j.pub)

    {log, listed} = author(log, a, {:create_thread, [thread_replica, "Demo thread"]}, delegation)
    {log, invite} = author(log, a, {:issue_invitation, [member, [thread_replica]]}, delegation)
    acceptance = Invitation.accept(j, prepared.replica, invite)

    {_log, admit} =
      author(log, a, {:admit_member, [invite.id, member, "member", acceptance]}, delegation)

    prepared.pending ++ [listed, invite, admit]
  end

  defp author(log, who, body, delegation) do
    op =
      Op.new(who, log.replica, Enum.sort(Log.frontier(log)), :command, body, cap: delegation.id)

    {Log.append!(log, op), op}
  end

  # --- a demo ecosystem fixture in the shape demo_ecosystem_prepare.exs writes -----------

  @doc """
  Two Treehouse instances whose trusted peers are the demo founder and neighbor,
  their seed files, and a demo-endpoints.json naming the steward. The steward is also
  returned under `founder` for the tests that predate the rename.
  """
  def ecosystem(dir) do
    identities = Path.join(dir, "identities")
    File.mkdir_p!(identities)
    File.chmod!(identities, 0o700)

    steward = seed_identity(identities, "participant_steward", "steward")
    neighbor = seed_identity(identities, "participant_neighbor", "neighbor")

    instances =
      for name <- ["treehouse_space", "treehouse_thread"] do
        server = seed_identity(identities, "carrier_#{name}", "relay-#{name}")
        replica = Lattice.Authority.bind_replica("replica:treehouse:test:#{name}", steward.pub)
        log_path = Path.join(dir, "#{name}.log")
        :ok = Log.dump(Log.new(replica), log_path)

        %{
          "name" => name,
          "realm" => server.realm_id,
          "identity_file" => Path.join(identities, "carrier_#{name}.seed"),
          "log_file" => log_path,
          "listener" => %{"ip" => "127.0.0.1", "port" => 0},
          "trusted_peers" =>
            Enum.map(
              [steward, neighbor],
              &%{"realm" => &1.realm_id, "pubkey" => Base.encode64(&1.pub)}
            ),
          "relay_realms" => [steward.realm_id, neighbor.realm_id]
        }
      end

    manifest_path = Path.join(dir, "manifest.json")

    File.write!(
      manifest_path,
      Jason.encode!(%{
        "version" => 1,
        "health" => %{"ip" => "127.0.0.1", "port" => 0},
        "instances" => instances
      })
    )

    File.chmod!(manifest_path, 0o600)

    participants =
      Map.new([steward, neighbor], fn who ->
        {who.realm_id, %{"realm" => who.realm_id, "pubkey" => Base.encode64(who.pub)}}
      end)

    File.write!(
      Path.join(dir, "demo-endpoints.json"),
      Jason.encode!(%{"participants" => participants, "endpoints" => []})
    )

    %{manifest_path: manifest_path, steward: steward, founder: steward, neighbor: neighbor}
  end

  defp seed_identity(dir, file, realm) do
    seed = :crypto.hash(:sha256, "demo-slot-fixture:#{file}:#{System.unique_integer()}")
    path = Path.join(dir, "#{file}.seed")
    File.write!(path, Base.encode16(seed, case: :lower) <> "\n")
    File.chmod!(path, 0o600)
    {pub, priv} = :crypto.generate_key(:eddsa, :ed25519, seed)
    %Identity{realm_id: realm, pub: pub, priv: priv}
  end

  # --- OS process helpers (as in demo_relay_node_test.exs) --------------------------------

  @doc """
  Spawn an elixir script; waits for PILOT_READY and, when asked, the demo ready lines.
  `opts` replace the token read, the parent read, the wait for an unread child to exit and the
  cleanup's registration and kill, and hook the end of that wait, for tests.
  """
  def spawn_node(script_args, wait \\ [], opts \\ []) do
    port =
      Port.open({:spawn_executable, elixir_bin()}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        {:line, 4_096},
        {:args, code_path_args() ++ script_args},
        {:cd, repo_root()}
      ])

    read = Keyword.get(opts, :read, &process_token/1)
    exit_wait = Keyword.get(opts, :exit_wait, 5_000)

    # A child that already exited has closed the port, which then names no pid.
    os_pid =
      case Port.info(port, :os_pid) do
        {:os_pid, pid} -> pid
        nil -> no_token!(port, nil, [], exit_wait)
      end

    parent = Keyword.get(opts, :parent, &process_parent/1)

    # Set once the port reports the exit, and read by the cleanup, which runs in another process.
    exited = :atomics.new(1, [])

    # The child may have exited and its pid been reused since the port named it. A token is taken
    # only when it reads the same on both sides of seeing that this BEAM spawned its holder.
    token =
      with {:ok, token} <- read.(os_pid),
           true <- child?(os_pid, parent),
           {:ok, ^token} <- read.(os_pid) do
        register = Keyword.get(opts, :register, &on_exit/1)
        kill = Keyword.get(opts, :kill, &terminate/2)
        register.(fn -> :atomics.get(exited, 1) == 1 || kill.(os_pid, token) end)
        token
      else
        _no_token_of_ours ->
          before_close = Keyword.get(opts, :before_close, fn _ -> :ok end)
          no_token!(port, os_pid, [], exit_wait, before_close)
      end

    seen = await(port, %{instances: %{}, lines: [], exited: exited}, [:pilot | wait])

    seen
    |> Map.delete(:exited)
    |> Map.merge(%{port: port, os_pid: os_pid, token: token})
  end

  # No token means no guarded kill, so no node is returned. A child that exits is reported as one
  # that did not become ready. Any other is left to halt on the stdin EOF that closing the port
  # gives it, once it reaches its reader.
  defp no_token!(port, os_pid, lines, exit_wait, before_close \\ fn _ -> :ok end) do
    receive do
      {^port, {:data, {_eol, line}}} ->
        no_token!(port, os_pid, [line | lines], exit_wait, before_close)

      {^port, {:exit_status, status}} ->
        flunk("node exited (#{status}) before ready:\n#{output(%{lines: lines})}")
    after
      exit_wait ->
        before_close.(port)
        close(port)
        gave_up!(port, os_pid, lines)
    end
  end

  # The child can exit at any moment, which closes the port: closing it again raises.
  defp close(port) do
    Port.close(port)
  rescue
    ArgumentError -> true
  end

  # An exit that arrived while the port was closing is still reported as an exit.
  defp gave_up!(port, os_pid, lines) do
    receive do
      {^port, {:data, {_eol, line}}} ->
        gave_up!(port, os_pid, [line | lines])

      {^port, {:exit_status, status}} ->
        flunk("node exited (#{status}) before ready:\n#{output(%{lines: lines})}")
    after
      0 -> flunk("process token unavailable for pid #{os_pid}:\n#{output(%{lines: lines})}")
    end
  end

  @doc "`spawn_node/3`, returning a node that did not become ready as `{:error, message}`."
  def try_spawn_node(script_args, wait \\ [], opts \\ []) do
    {:ok, spawn_node(script_args, wait, opts)}
  rescue
    error in ExUnit.AssertionError -> {:error, error.message}
  end

  defp await(_port, seen, []), do: seen

  defp await(port, seen, waiting) do
    receive do
      {^port, {:data, {:eol, line}}} ->
        seen = %{seen | lines: [line | seen.lines]}

        case String.split(String.trim(line), " ") do
          ["INSTANCE", name, ws_port, pubkey] ->
            entry = %{port: String.to_integer(ws_port), pubkey: pubkey}
            await(port, %{seen | instances: Map.put(seen.instances, name, entry)}, waiting)

          ["DEMO_ADMIT_READY", bound] ->
            await(port, Map.put(seen, :admit_port, String.to_integer(bound)), waiting -- [:admit])

          ["DEMO_SLOTS_READY", status] ->
            await(port, Map.put(seen, :slots, status), waiting -- [:slots])

          ["PILOT_READY" | _] ->
            await(port, seen, waiting -- [:pilot])

          _other ->
            await(port, seen, waiting)
        end

      {^port, {:data, {:noeol, line}}} ->
        await(port, %{seen | lines: [line | seen.lines]}, waiting)

      {^port, {:exit_status, status}} ->
        :atomics.put(seen.exited, 1, 1)
        flunk("node exited (#{status}) before ready:\n#{output(seen)}")
    after
      90_000 -> flunk("node never became ready (#{inspect(waiting)}):\n#{output(seen)}")
    end
  end

  def output(seen), do: seen.lines |> Enum.reverse() |> Enum.join("\n")

  def drain(port, acc \\ []) do
    receive do
      {^port, {:data, {_eol, line}}} -> drain(port, [line | acc])
    after
      0 -> acc |> Enum.reverse() |> Enum.join("\n")
    end
  end

  @doc "The start token of `os_pid`, which tells it apart from a later holder of the same pid."
  def process_token!(os_pid) do
    case process_token(os_pid) do
      {:ok, token} -> token
      :error -> flunk("process token unavailable for pid #{os_pid}")
    end
  end

  @doc "Whether this BEAM spawned `os_pid`: a port child is forked by the BEAM's `erl_child_setup`."
  def child?(os_pid, parent \\ &process_parent/1) do
    with {:ok, setup} <- parent.(os_pid),
         {:ok, beam} <- parent.(setup) do
      beam == String.to_integer(System.pid())
    else
      :error -> false
    end
  end

  @doc """
  Kills `os_pid` only while its start token is still `token`. A matching token
  names the process but does not stop something else from ending it before the
  kill, after which its pid can be reused. So callers take turns per pid, a turn
  lasts until a killed process no longer matches, and the kill follows only a
  process seen stopped, which does not exit by itself. Anything else the second
  look finds, or a look that fails, is continued. A kill from outside this
  function takes no turn and is not covered. `opts` replace the token read, the
  process state and the signal for tests.
  """
  def terminate(os_pid, token, opts \\ []) do
    read = Keyword.get(opts, :read, &process_token/1)
    state = Keyword.get(opts, :state, &process_state/1)
    signal = Keyword.get(opts, :signal, &signal/2)

    # :global drops the lock if its holder dies.
    :global.trans({{__MODULE__, os_pid}, self()}, fn ->
      if read.(os_pid) == {:ok, token} do
        signal.("STOP", os_pid)
        # CONT unless verified, also when a look raises: a node left stopped
        # never reads the stdin EOF that would halt it.
        verified =
          try do
            stopped?(os_pid, token, read, state, 100)
          catch
            _kind, _reason -> false
          end

        if verified do
          signal.("KILL", os_pid)
          await_gone(os_pid, token, read, 1_000)
        else
          signal.("CONT", os_pid)
        end
      end

      :ok
    end)
  end

  # STOP is not instant, so the state is polled. The token is read after the
  # state: a match then means the stopped state was this process's.
  defp stopped?(os_pid, token, read, state, tries) do
    seen = state.(os_pid)

    cond do
      read.(os_pid) != {:ok, token} -> false
      match?({:ok, "T" <> _}, seen) -> true
      tries == 0 -> false
      true -> pause() && stopped?(os_pid, token, read, state, tries - 1)
    end
  end

  defp await_gone(os_pid, token, read, tries) do
    cond do
      read.(os_pid) != {:ok, token} -> :ok
      tries == 0 -> flunk("pid #{os_pid} still holds its start token after KILL")
      true -> pause() && await_gone(os_pid, token, read, tries - 1)
    end
  end

  defp pause, do: Process.sleep(10) == :ok

  defp signal(name, os_pid),
    do: System.cmd("kill", ["-" <> name, Integer.to_string(os_pid)], stderr_to_stdout: true)

  defp process_token(os_pid) do
    case proc_stat_field(os_pid, 19) do
      {:ok, token} -> {:ok, {:proc_start, token}}
      :error -> ps_start_token(os_pid)
    end
  end

  defp process_state(os_pid) do
    case proc_stat_field(os_pid, 0) do
      {:ok, state} -> {:ok, state}
      :error -> ps_field(os_pid, "state=")
    end
  end

  defp process_parent(os_pid) do
    read =
      with :error <- proc_stat_field(os_pid, 1), do: ps_field(os_pid, "ppid=")

    with {:ok, value} <- read, do: {:ok, String.to_integer(value)}
  end

  # The fields after the command name: 0 is the state, 1 the parent, 19 the start time.
  defp proc_stat_field(os_pid, index) do
    with {:ok, stat} <- File.read("/proc/#{os_pid}/stat"),
         [fields] <- Regex.run(~r/^\d+ \(.*\) (.*)$/s, stat, capture: :all_but_first),
         value when is_binary(value) <- fields |> String.split() |> Enum.at(index) do
      {:ok, value}
    else
      _unavailable -> :error
    end
  end

  defp ps_start_token(os_pid) do
    with {:ok, token} <- ps_field(os_pid, "lstart="), do: {:ok, {:ps_start, token}}
  end

  defp ps_field(os_pid, field) do
    case System.cmd("ps", ["-o", field, "-p", Integer.to_string(os_pid)], stderr_to_stdout: true) do
      {output, 0} ->
        case String.trim(output) do
          "" -> :error
          value -> {:ok, value}
        end

      {_output, _status} ->
        :error
    end
  end

  def kill(%{port: port, os_pid: os_pid, token: token}) do
    :ok = terminate(os_pid, token)
    assert_receive {^port, {:exit_status, _status}}, 10_000
  end

  def stop(%{port: port}) do
    true = Port.command(port, "stop\n")
    assert_receive {^port, {:exit_status, 0}}, 10_000
  end

  def run_script(script, args) do
    System.cmd(elixir_bin(), code_path_args() ++ [script | args],
      cd: repo_root(),
      stderr_to_stdout: true
    )
  end

  def code_path_args do
    :code.get_path()
    |> Enum.map(&List.to_string/1)
    |> Enum.filter(&String.contains?(&1, "_build"))
    |> Enum.flat_map(&["-pa", &1])
  end

  def elixir_bin do
    shim = Path.expand("~/.asdf/shims/elixir")

    cond do
      File.exists?(shim) -> shim
      path = System.find_executable("elixir") -> path
      true -> flunk("no elixir executable available to spawn the demo node")
    end
  end

  def repo_root, do: Path.expand("../../../..", __DIR__)

  # --- HTTP -------------------------------------------------------------------------------

  def post(port, path, body) do
    url = ~c"http://127.0.0.1:#{port}#{path}"

    {:ok, {{_http, status, _reason}, _headers, response}} =
      :httpc.request(
        :post,
        {url, [], ~c"application/json", Jason.encode!(body)},
        [timeout: 60_000],
        body_format: :binary
      )

    {status, Jason.decode!(response)}
  end
end
