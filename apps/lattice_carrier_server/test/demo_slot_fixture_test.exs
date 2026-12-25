defmodule LatticeCarrierServer.DemoSlotFixtureTest do
  use ExUnit.Case, async: true

  alias LatticeCarrierServer.DemoSlotFixture, as: Slots

  # Row 679: the on_exit cleanup must not signal a pid that another process now holds.
  test "the cleanup kill signals a pid only while its start token matches" do
    port =
      Port.open({:spawn_executable, System.find_executable("sleep")}, [
        :exit_status,
        {:args, ["30"]}
      ])

    {:os_pid, os_pid} = Port.info(port, :os_pid)
    token = Slots.process_token!(os_pid)
    on_exit(fn -> Slots.terminate(os_pid, token) end)

    assert Slots.terminate(os_pid, {:other_start, "other"}) == :ok
    refute_receive {^port, {:exit_status, _status}}, 500
    assert Slots.process_token!(os_pid) == token
    {state, 0} = System.cmd("ps", ["-o", "state=", "-p", Integer.to_string(os_pid)])
    refute String.starts_with?(state, "T")

    assert Slots.terminate(os_pid, token) == :ok
    assert_receive {^port, {:exit_status, _status}}, 10_000

    # What on_exit sees after a test that already stopped its node.
    assert Slots.terminate(os_pid, token) == :ok
  end

  # Real pid reuse cannot be forced, so the token changes under an injected read:
  # the process verified first is gone and another holds its pid from then on.
  test "the cleanup kill never reaches a process that took the pid after the check" do
    {:ok, reads} = Agent.start_link(fn -> [{:ok, :mine}] end)

    read = fn _os_pid ->
      Agent.get_and_update(reads, fn
        [next | rest] -> {next, rest}
        [] -> {{:ok, :replacement}, []}
      end)
    end

    signal = fn name, _os_pid -> send(self(), {:signal, name}) end

    state = fn _os_pid -> {:ok, "T"} end
    assert Slots.terminate(4_242, :mine, read: read, state: state, signal: signal) == :ok
    refute_received {:signal, "KILL"}
    assert_received {:signal, "STOP"}
    assert_received {:signal, "CONT"}
  end

  test "a failed second read leaves the process running, not stopped" do
    {:ok, reads} = Agent.start_link(fn -> 0 end)

    read = fn _os_pid ->
      case Agent.get_and_update(reads, &{&1, &1 + 1}) do
        0 -> {:ok, :mine}
        _ -> raise "token read failed"
      end
    end

    signal = fn name, _os_pid -> send(self(), {:signal, name}) end

    state = fn _os_pid -> {:ok, "T"} end
    assert Slots.terminate(4_242, :mine, read: read, state: state, signal: signal) == :ok
    assert_received {:signal, "STOP"}
    assert_received {:signal, "CONT"}
    refute_received {:signal, "KILL"}
  end

  # A matching token names the process, not who else may end it, so a second
  # caller must not start until the first caller's kill has taken effect.
  test "a second cleanup kill waits for the first and never reaches a later pid holder" do
    test = self()
    {:ok, holder} = Agent.start_link(fn -> :mine end)

    opts = fn caller ->
      [
        read: fn _os_pid ->
          send(test, {caller, :read})
          {:ok, Agent.get(holder, & &1)}
        end,
        state: fn _os_pid -> {:ok, "T"} end,
        signal: fn name, _os_pid ->
          send(test, {caller, :signal, name})

          if {caller, name} == {:first, "KILL"} do
            receive do: (:deliver -> :ok)
          end
        end
      ]
    end

    first = Task.async(fn -> Slots.terminate(4_242, :mine, opts.(:first)) end)
    assert_receive {:first, :signal, "KILL"}
    second = Task.async(fn -> Slots.terminate(4_242, :mine, opts.(:second)) end)
    refute_receive {:second, :read}, 300

    # The kill is sent but the process is not gone yet: still the first's turn.
    send(first.pid, :deliver)
    refute_receive {:second, :read}, 300

    Agent.update(holder, fn _ -> :replacement end)
    assert Task.await(first) == :ok
    assert Task.await(second) == :ok
    assert_received {:second, :read}
    refute_received {:second, :signal, _name}
  end

  test "a matching process that is not seen stopped is continued, not killed" do
    signal = fn name, _os_pid -> send(self(), {:signal, name}) end

    assert Slots.terminate(4_242, :mine,
             read: fn _os_pid -> {:ok, :mine} end,
             state: fn _os_pid -> {:ok, "S"} end,
             signal: signal
           ) == :ok

    assert_received {:signal, "STOP"}
    assert_received {:signal, "CONT"}
    refute_received {:signal, "KILL"}
  end

  # Row 820: a child can refuse and exit before its token is read, and that refusal is what the
  # relay retry looks for.
  test "a node that exited before its token was read is reported as exited" do
    script = ["-e", "IO.puts(:stderr, \"PILOT_REFUSED :taken\"); System.halt(1)"]

    assert {:error, "node exited (1) before ready:\n" <> output} =
             Slots.try_spawn_node(script, [], read: fn _ -> :error end, exit_wait: 60_000)

    assert output =~ "PILOT_REFUSED :taken"
  end

  test "a running node without a token is never returned" do
    assert {:error, "process token unavailable for pid " <> _} =
             Slots.try_spawn_node(["-e", "IO.gets(\"\")"], [],
               read: fn _ -> :error end,
               exit_wait: 200
             )
  end

  # The pid may be reused between reading it from the port and reading its token, so a token is
  # taken only for a process this BEAM spawned.
  test "a token read for a process this BEAM did not spawn is not used" do
    script = ["-e", "IO.puts(\"PILOT_READY 0\"); IO.gets(\"\")"]

    assert {:error, "process token unavailable for pid " <> _} =
             Slots.try_spawn_node(script, [], parent: fn _ -> {:ok, 1} end, exit_wait: 200)
  end

  test "only a process this BEAM spawned counts as its child" do
    port =
      Port.open({:spawn_executable, System.find_executable("sleep")}, [
        :exit_status,
        {:args, ["30"]}
      ])

    {:os_pid, os_pid} = Port.info(port, :os_pid)
    token = Slots.process_token!(os_pid)
    on_exit(fn -> Slots.terminate(os_pid, token) end)

    assert Slots.child?(os_pid)
    refute Slots.child?(String.to_integer(System.pid()))
    refute Slots.child?(1)
  end

  test "a token that changes across the parent check is not used" do
    {:ok, reads} = Agent.start_link(fn -> 0 end)
    read = fn _ -> {:ok, Agent.get_and_update(reads, &{&1, &1 + 1})} end
    script = ["-e", "IO.puts(\"PILOT_READY 0\"); IO.gets(\"\")"]

    assert {:error, "process token unavailable for pid " <> _} =
             Slots.try_spawn_node(script, [], read: read, parent: &ours/1, exit_wait: 200)
  end

  # A child this BEAM spawned later could hold the pid of one that has exited, and would pass the
  # parent check, so a cleanup kill is dropped once the port reports the exit.
  test "no cleanup kill is left for a node whose exit the port reported" do
    assert {:error, "node exited (1) before ready:\n" <> _} =
             Slots.try_spawn_node(["-e", "System.halt(1)"], [], cleanup_opts())

    assert_received {:cleanup, cleanup}
    cleanup.()
    refute_received {:killed, _pid, _token}
  end

  test "the cleanup kill stays for a node that is running" do
    script = ["-e", "IO.puts(\"PILOT_READY 0\"); IO.gets(\"\")"]
    assert {:ok, node} = Slots.try_spawn_node(script, [], cleanup_opts())

    assert_received {:cleanup, cleanup}
    cleanup.()
    assert_received {:killed, pid, :mine}
    assert pid == node.os_pid
    Port.close(node.port)
  end

  defp cleanup_opts do
    test = self()

    [
      read: fn _ -> {:ok, :mine} end,
      parent: &ours/1,
      register: &send(test, {:cleanup, &1}),
      kill: &send(test, {:killed, &1, &2})
    ]
  end

  # A parent read that makes any pid a child of this BEAM.
  defp ours(:setup), do: {:ok, String.to_integer(System.pid())}
  defp ours(_os_pid), do: {:ok, :setup}

  # The child can exit after the deadline passes and before its port is closed.
  test "a node that exits as the token wait ends is reported as exited" do
    script = ["-e", "IO.gets(\"\"); IO.puts(\"PILOT_REFUSED :taken\"); System.halt(1)"]

    exit_first = fn port ->
      Port.command(port, "go\n")
      await_closed(port, 3_000)
    end

    assert {:error, "node exited (1) before ready:\n" <> output} =
             Slots.try_spawn_node(script, [],
               read: fn _ -> :error end,
               exit_wait: 200,
               before_close: exit_first
             )

    assert output =~ "PILOT_REFUSED :taken"
  end

  defp await_closed(port, tries) do
    cond do
      Port.info(port) == nil -> :ok
      tries == 0 -> flunk("the node did not exit")
      true -> Process.sleep(10) && await_closed(port, tries - 1)
    end
  end
end
