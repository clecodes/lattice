defmodule LatticeCarrierServer.ReadSnapshotTest do
  @moduledoc """
  Paged reads share one ordering of each served log value, and answer exactly
  what an independent per-request computation would.
  """
  use ExUnit.Case, async: false

  alias Lattice.Carrier.Wire
  alias Lattice.{Dag, Identity, Log, Op, Sync}
  alias LatticeCarrierServer.Holder

  @replica "replica:read-snapshot:test"

  test "a full pull orders the log once, however many pages it takes" do
    {pages, sorts} =
      [200, 400, 800]
      |> Enum.map(fn count ->
        holder = start_holder({:log, chain(count)})
        {pages, first} = traced_sorts(holder, fn -> drain(holder, :pull, []) end)
        {_pages, again} = traced_sorts(holder, fn -> drain(holder, :pull, []) end)
        {length(pages), {first, again}}
      end)
      |> Enum.unzip()

    assert [small, medium, large] = pages
    assert small > 2 and medium > small and large > medium
    assert sorts == [{1, 0}, {1, 0}, {1, 0}]
  end

  test "a frontier read never orders the log" do
    holder = start_holder({:log, chain(400)})

    assert {pages, 0} = traced_sorts(holder, fn -> drain(holder, :frontier, []) end)
    assert pages != []
  end

  test "pages, cursors and digests match an independent computation on one warm holder" do
    log = braid(300)
    holder = start_holder({:log, log})
    ids = log |> Log.op_ids() |> Enum.sort()
    topo_ids = log |> Log.topo_ops() |> Enum.map(& &1.id)

    haves = [
      [],
      Enum.take(topo_ids, 90),
      Enum.take_every(ids, 3),
      Enum.reverse(Enum.take(ids, 40)) ++ Enum.take(ids, 40) ++ ["unknown"],
      ids
    ]

    for have <- haves, kind <- [:pull, :frontier] do
      entries =
        if kind == :pull,
          do: log |> Sync.missing(MapSet.new(have)) |> Enum.map(&Wire.encode_op/1),
          else: ids

      token = %{"version" => 1, "snapshot" => digest({:carrier_page_v1, kind, @replica, ids})}

      token =
        if kind == :pull,
          do: Map.put(token, "have", digest(have |> Enum.uniq() |> Enum.sort())),
          else: token

      pages = drain(holder, kind, have)
      key = if kind == :pull, do: "ops", else: "ids"
      assert Enum.flat_map(pages, & &1[key]) == entries

      Enum.reduce(pages, 0, fn page, served ->
        served = served + length(page[key])

        if cursor = page["next_cursor"] do
          last = List.last(page[key])
          after_id = if kind == :pull, do: last["id"], else: last
          assert cursor == Map.merge(token, %{"offset" => served, "after" => after_id})
        end

        served
      end)
    end
  end

  test "a warm holder answers for any served log exactly as a cold one does" do
    log = chain(200)
    warm = start_holder({:log, log})
    [first | _] = drain(warm, :pull, [])
    [frontier | _] = drain(warm, :frontier, [])
    cursor = first["next_cursor"]
    first_id = hd(first["ops"])["id"]

    author = author()
    grown = Log.append!(log, Op.new(author, @replica, Log.frontier(log), :command, {:post, "n"}))
    forged = %{Op.new(author, @replica, [], :command, {:post, "forged"}) | sig: <<0::512>>}
    assert {:quarantined, quarantined, _reason} = Log.accept(log, forged)

    requests =
      for kind <- [:pull, :frontier],
          have <- [[], [first_id], [1]],
          cursor <- [
            nil,
            cursor,
            frontier["next_cursor"],
            Map.put(cursor, "offset", 201),
            Map.put(cursor, "after", first_id),
            Map.put(cursor, "snapshot", String.duplicate("0", 64)),
            "opaque"
          ] do
        {kind, have, cursor}
      end

    for served <- [grown, quarantined, %{log | replica: "replica:other"}, Log.new(@replica), log] do
      :sys.replace_state(warm, &%{&1 | log: served})
      cold = start_holder({:log, served})

      for {kind, have, cursor} <- requests do
        assert Holder.read_page(warm, kind, have, cursor) ==
                 Holder.read_page(cold, kind, have, cursor)
      end
    end

    # Quarantine evidence leaves the ids alone, so a continuation stays good.
    :sys.replace_state(warm, &%{&1 | log: quarantined})
    assert {:ok, %{"ops" => [_ | _]}} = Holder.read_page(warm, :pull, [], cursor)
  end

  @tag :tmp_dir
  test "a relay between pages retires the continuation and serves the new op", %{tmp_dir: dir} do
    log = chain(200)
    path = Path.join(dir, "space.log")
    :ok = Log.dump(log, path)
    author = author()
    holder = start_holder({:path, path}, [author.realm_id])
    [first | _] = drain(holder, :pull, [])

    op = Op.new(author, @replica, Log.frontier(log), :command, {:post, "relayed"})
    assert {:ok, %{accepted: [id]}} = Holder.relay(holder, author.realm_id, op)
    assert :sys.get_state(holder).snapshot == nil

    assert {:error, :stale_cursor} =
             Holder.read_page(holder, :pull, [], first["next_cursor"])

    assert holder |> drain(:pull, []) |> Enum.flat_map(& &1["ops"]) |> List.last() ==
             Wire.encode_op(op)

    assert holder |> drain(:frontier, []) |> Enum.any?(&(id in &1["ids"]))
  end

  test "formatted status leaves the read snapshot out" do
    holder = start_holder({:log, chain(3)})
    drain(holder, :pull, [])
    state = :sys.get_state(holder)
    assert state.snapshot

    assert %{state: %{identity: %{priv: :redacted}} = formatted} =
             Holder.format_status(%{state: state})

    refute Map.has_key?(formatted, :snapshot)
  end

  defp drain(holder, kind, have, cursor \\ nil, pages \\ []) do
    assert length(pages) < 50
    assert {:ok, page} = Holder.read_page(holder, kind, have, cursor)

    case page do
      %{"next_cursor" => next} -> drain(holder, kind, have, next, [page | pages])
      _terminal -> Enum.reverse([page | pages])
    end
  end

  # A private trace session counts only the holder's own whole-log sorts.
  defp traced_sorts(holder, fun) do
    pid = GenServer.whereis(holder)
    Code.ensure_loaded!(Dag)
    session = :trace.session_create(__MODULE__, self(), [])

    try do
      1 = :trace.process(session, pid, true, [:call])
      1 = :trace.function(session, {Dag, :topo_sort, 1}, true, [])
      result = fun.()
      ref = :trace.delivered(session, pid)
      assert_receive {:trace_delivered, ^pid, ^ref}
      {result, count_sorts(pid, 0)}
    after
      :trace.session_destroy(session)
    end
  end

  defp count_sorts(pid, count) do
    receive do
      {:trace, ^pid, :call, {Dag, :topo_sort, _args}} -> count_sorts(pid, count + 1)
    after
      0 -> count
    end
  end

  defp digest(term) do
    :crypto.hash(:sha256, :erlang.term_to_binary(term)) |> Base.encode16(case: :lower)
  end

  defp start_holder(source, relay_realms \\ []) do
    start_supervised!(
      Supervisor.child_spec(
        {Holder,
         name: {:global, {__MODULE__, make_ref()}},
         identity: Identity.from_seed("server", "read-snapshot-server"),
         source: source,
         relay_realms: relay_realms},
        id: make_ref()
      )
    )
  end

  defp author, do: Identity.from_seed("author", "read-snapshot-author")

  defp chain(count), do: build(count, 1)
  defp braid(count), do: build(count, 3)

  # Each op depends on the two newest of the `width` open tips.
  defp build(count, width) do
    author = author()

    1..count
    |> Enum.reduce({Log.new(@replica), []}, fn index, {log, tips} ->
      body = {:post, "#{index}: #{String.duplicate("ordinary post text ", 24)}"}
      op = Op.new(author, @replica, Enum.take(tips, 2), :command, body)
      {Log.append!(log, op), Enum.take([op.id | tips], width)}
    end)
    |> elem(0)
  end
end
