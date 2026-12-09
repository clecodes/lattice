defmodule TownshipWeb.InstrumentSourceCacheTest do
  # Overrides process-global source config.
  use TownshipWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  setup do
    previous = Application.fetch_env!(:township_web, :instrument_source)
    TownshipWeb.CountingSource.reset()
    Application.put_env(:township_web, :instrument_source, TownshipWeb.CountingSource)

    on_exit(fn ->
      Application.put_env(:township_web, :instrument_source, previous)
      TownshipWeb.CountingSource.clear()
      # Restore the cache to the real source so later tests see the real bundle.
      TownshipWeb.InstrumentSource.refresh()
    end)
  end

  test "ten plain GET /township requests do not each load and verify the bundle", %{conn: conn} do
    for _ <- 1..10 do
      conn = get(conn, "/township")
      assert html_response(conn, 200) =~ "Township"
    end

    # The one load happened at application start, before the counting source was installed.
    assert TownshipWeb.CountingSource.count() == 0
  end

  test "repeated load/0 calls never reach the source" do
    for _ <- 1..10, do: assert({:ok, _} = TownshipWeb.InstrumentSource.load())
    assert TownshipWeb.CountingSource.count() == 0
  end

  test "an error result is loaded once and reused across requests", %{conn: conn} do
    TownshipWeb.CountingSource.fail_with(["audit.json mismatch"])

    assert {:error, {:bundle_unverified, ["audit.json mismatch"]}} =
             TownshipWeb.InstrumentSource.refresh()

    assert TownshipWeb.CountingSource.count() == 1

    for _ <- 1..10 do
      {:ok, view, _html} = live(get(conn, "/township"), "/township")
      assert has_element?(view, "#instrument-unavailable", "Instrument unavailable")
    end

    assert TownshipWeb.CountingSource.count() == 1
  end

  test "refresh causes exactly one more load and the page shows the new result", %{conn: conn} do
    TownshipWeb.CountingSource.fail_with(["first"])
    TownshipWeb.InstrumentSource.refresh()
    assert TownshipWeb.CountingSource.count() == 1

    {:ok, view, _html} = live(get(conn, "/township"), "/township")
    assert has_element?(view, "#instrument-unavailable")

    TownshipWeb.CountingSource.delegate()
    assert {:ok, _payload} = TownshipWeb.InstrumentSource.refresh()
    assert TownshipWeb.CountingSource.count() == 2

    {:ok, view, _html} = live(get(conn, "/township"), "/township")
    refute has_element?(view, "#instrument-unavailable")
    assert TownshipWeb.CountingSource.count() == 2
  end

  test "explicit options bypass the stored result" do
    TownshipWeb.CountingSource.fail_with(["cached error"])
    TownshipWeb.InstrumentSource.refresh()
    assert TownshipWeb.CountingSource.count() == 1

    bundle_dir = Application.fetch_env!(:township_web, :bundle_dir)

    assert {:ok, _payload} =
             TownshipWeb.InstrumentSource.load(
               source: TownshipWeb.InstrumentSource.Bundle,
               bundle_dir: bundle_dir
             )

    assert TownshipWeb.CountingSource.count() == 1

    assert {:error, {:bundle_unverified, ["cached error"]}} =
             TownshipWeb.InstrumentSource.load()

    assert TownshipWeb.CountingSource.count() == 1
  end

  test "a stopped cache keeps serving the last verified result without reloading" do
    :ok = Supervisor.terminate_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)

    on_exit(fn ->
      Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    end)

    for _ <- 1..10, do: assert({:ok, _payload} = TownshipWeb.InstrumentSource.load())
    assert TownshipWeb.CountingSource.count() == 0
  end

  test "with no stored result at all, load/0 still returns a result" do
    :ok = Supervisor.terminate_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    TownshipWeb.InstrumentSource.Cache.clear()

    on_exit(fn ->
      Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    end)

    assert {:ok, _payload} = TownshipWeb.InstrumentSource.load()
    assert TownshipWeb.CountingSource.count() == 1
  end

  test "refresh with the cache stopped still replaces the stored result" do
    :ok = Supervisor.terminate_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)

    on_exit(fn ->
      Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    end)

    TownshipWeb.CountingSource.fail_with(["corrupt"])

    assert {:error, {:bundle_unverified, ["corrupt"]}} = TownshipWeb.InstrumentSource.refresh()
    assert {:error, {:bundle_unverified, ["corrupt"]}} = TownshipWeb.InstrumentSource.load()
    assert TownshipWeb.CountingSource.count() == 1
  end

  test "a slow refresh that began first cannot overwrite the result of a later restart" do
    :ok = Supervisor.terminate_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)

    on_exit(fn ->
      Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    end)

    TownshipWeb.CountingSource.gate(self(), ["older"])
    slow = Task.async(fn -> TownshipWeb.InstrumentSource.refresh() end)
    assert_receive {:counting_source_waiting, loader}, 5_000

    # The restart loads a newer result while the older refresh is still loading.
    TownshipWeb.CountingSource.fail_with(["newer"])

    restart =
      Task.async(fn ->
        Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
      end)

    # The restart waits for the refresh in progress instead of loading beside it.
    refute Task.yield(restart, 200)
    assert TownshipWeb.CountingSource.count() == 1

    TownshipWeb.CountingSource.release(loader)
    assert {:error, {:bundle_unverified, ["older"]}} = Task.await(slow, 5_000)
    assert {:ok, _pid} = Task.await(restart, 5_000)

    assert {:error, {:bundle_unverified, ["newer"]}} = TownshipWeb.InstrumentSource.load()
    assert TownshipWeb.CountingSource.count() == 2
  end

  test "refresh works when the cache process stops between calls" do
    assert {:ok, _payload} = TownshipWeb.InstrumentSource.refresh()
    :ok = Supervisor.terminate_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)

    on_exit(fn ->
      Supervisor.restart_child(TownshipWeb.Supervisor, TownshipWeb.InstrumentSource.Cache)
    end)

    assert {:ok, _payload} = TownshipWeb.InstrumentSource.refresh()
    assert TownshipWeb.CountingSource.count() == 2
  end
end
