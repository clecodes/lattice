defmodule LatticeCarrierServer.FenceRecoveryTest do
  @moduledoc """
  Row 721: a holder fenced after an ambiguous storage outcome proves its path
  again, in place, before it accepts writes.
  """
  use ExUnit.Case, async: false

  alias LatticeCarrierServer.Operator.ReleaseGate

  @moduletag :capture_log

  @route "route"
  @key {:holder, @route}

  test "only the recorded holder, with no write or proof in flight, unfences a key" do
    owner = gate!()
    {:ok, start} = ReleaseGate.acquire(owner, @key)
    :ok = ReleaseGate.complete(owner, start, @key, self())

    {:ok, write} = ReleaseGate.acquire(owner, {:holder_write, @key, self()})
    :ok = ReleaseGate.fence_writes(owner, @key)
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    :ok = ReleaseGate.finish(owner, write)

    assert {:error, :persistence_ambiguous} =
             ReleaseGate.acquire(owner, {:holder_write, @key, self()})

    # A proof is admitted through the fence, one at a time.
    {:ok, proof} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    assert :ok = ReleaseGate.authorize_write(owner, proof)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    :ok = ReleaseGate.finish(owner, proof)

    assert {:error, _} = Task.await(Task.async(fn -> ReleaseGate.unfence_writes(owner, @key) end))
    stranger = spawn(fn -> Process.sleep(:infinity) end)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, stranger})
    Process.exit(stranger, :kill)

    assert ReleaseGate.accepting?(owner)
    assert :ok = ReleaseGate.unfence_writes(owner, @key)
    {:ok, again} = ReleaseGate.acquire(owner, {:holder_write, @key, self()})
    :ok = ReleaseGate.finish(owner, again)

    :ok = ReleaseGate.fence_writes(owner, @key)
    {:ok, late} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
    {:ok, closing} = ReleaseGate.close(owner, "attempt", %{})
    # Like a write lease, a proof lease is hidden from snapshots but blocks a commit.
    assert closing.leases == %{}
    assert {:error, :release_closed} = ReleaseGate.authorize_write(owner, late)
    :ok = ReleaseGate.finish(owner, late)
    assert {:error, _} = ReleaseGate.unfence_writes(owner, @key)
    assert {:error, _} = ReleaseGate.acquire(owner, {:holder_recovery, @key, self()})
  end

  defp gate! do
    start_supervised!({ReleaseGate, latch: :atomics.new(1, [])})
    ReleaseGate.owner()
  end
end
