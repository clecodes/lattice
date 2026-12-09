defmodule TownshipWeb.InstrumentSourceCacheTest do
  # Overrides process-global source config.
  use TownshipWeb.ConnCase, async: false

  setup do
    previous = Application.fetch_env!(:township_web, :instrument_source)
    TownshipWeb.CountingSource.reset()
    Application.put_env(:township_web, :instrument_source, TownshipWeb.CountingSource)

    on_exit(fn ->
      Application.put_env(:township_web, :instrument_source, previous)
      TownshipWeb.CountingSource.clear()
    end)
  end

  test "ten plain GET /township requests do not each load and verify the bundle", %{conn: conn} do
    for _ <- 1..10 do
      conn = get(conn, "/township")
      assert html_response(conn, 200) =~ "Township"
    end

    # Fixed behaviour: at most the one load made when the cache started.
    assert TownshipWeb.CountingSource.count() <= 1
  end
end
