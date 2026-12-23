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
end
