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

    assert Slots.terminate(os_pid, token) == :ok
    assert_receive {^port, {:exit_status, _status}}, 10_000

    # What on_exit sees after a test that already stopped its node.
    assert Slots.terminate(os_pid, token) == :ok
  end
end
