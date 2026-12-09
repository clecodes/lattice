defmodule Lattice2.CrdtPropertyTest do
  @moduledoc """
  Phase B gate: the three hand-rolled CRDTs obey the CvRDT join laws —
  commutativity, associativity, idempotence — which is what guarantees that
  reduction converges regardless of delivery order.
  """
  use ExUnit.Case, async: true
  use ExUnitProperties

  alias Lattice.Crdt.{CausalList, Lww, OrSet}

  # --- LWW -----------------------------------------------------------------

  defp lww_gen do
    gen all(writes <- list_of({integer(0..50), integer(0..3), term_value()}, max_length: 12)) do
      Enum.reduce(writes, Lww.new(), fn {height, actor, value}, acc ->
        Lww.put(acc, value, {height, actor})
      end)
    end
  end

  defp term_value, do: one_of([integer(), string(:alphanumeric, max_length: 6), boolean()])

  property "Lww.merge is commutative, associative, idempotent" do
    check all(a <- lww_gen(), b <- lww_gen(), c <- lww_gen()) do
      assert Lww.merge(a, b) == Lww.merge(b, a)
      assert Lww.merge(Lww.merge(a, b), c) == Lww.merge(a, Lww.merge(b, c))
      assert Lww.merge(a, a) == a
    end
  end

  property "Lww keeps the write with the greatest (unique) tag" do
    # Tags are unique in the real system (`{height, op_id}`); use a monotonic index
    # so the "greatest" write is unambiguous.
    check all(values <- list_of(integer(), min_length: 1, max_length: 10)) do
      indexed = Enum.with_index(values)
      reg = Enum.reduce(indexed, Lww.new(), fn {v, i}, acc -> Lww.put(acc, v, i) end)
      {expected, _i} = List.last(indexed)
      assert Lww.value(reg, :none) == expected
    end
  end

  # --- OR-Set --------------------------------------------------------------

  defp or_set_gen do
    gen all(ops <- list_of(or_set_op(), max_length: 14)) do
      Enum.reduce(ops, {OrSet.new(), 0}, fn op, {set, tag} ->
        case op do
          {:add, e} -> {OrSet.add(set, e, tag), tag + 1}
          {:remove, e} -> {OrSet.remove_elem(set, e), tag + 1}
        end
      end)
      |> elem(0)
    end
  end

  defp or_set_op do
    one_of([
      {:add, member()},
      {:remove, member()}
    ])
  end

  defp member, do: member_of([:a, :b, :c, :d])

  property "OrSet.merge is commutative, associative, idempotent" do
    check all(a <- or_set_gen(), b <- or_set_gen(), c <- or_set_gen()) do
      assert OrSet.value(OrSet.merge(a, b)) == OrSet.value(OrSet.merge(b, a))
      assert OrSet.merge(a, b) == OrSet.merge(b, a)

      left = OrSet.merge(OrSet.merge(a, b), c)
      right = OrSet.merge(a, OrSet.merge(b, c))
      assert OrSet.value(left) == OrSet.value(right)
      assert left == right

      assert OrSet.value(OrSet.merge(a, a)) == OrSet.value(a)
      assert OrSet.merge(a, a) == a
    end
  end

  property "OrSet add-wins: a concurrent add survives a remove that never saw its tag" do
    check all(elem <- member()) do
      # Replica A: add (tag 0) then observed-remove (retires tag 0).
      a = OrSet.new() |> OrSet.add(elem, {:a, 0})
      a = OrSet.remove(a, OrSet.tags_for(a, elem))
      # Replica B: a concurrent add with a tag A never observed.
      b = OrSet.add(OrSet.new(), elem, {:b, 0})

      merged = OrSet.merge(a, b)
      assert elem in OrSet.value(merged)
    end
  end

  # --- CausalList ----------------------------------------------------------

  # Ids come from a small shared pool so independently generated lists insert,
  # edit and tombstone the same elements (concurrent edits and deletes collide).
  # Each pool id carries one fixed value and sort key, mirroring the real-system
  # invariant that an id is a content hash of its insert. Edit tags are
  # `{height, edit_op_id}` with a tiny height range, so concurrent edits of one id
  # often race on height. The edit body is a fixed function of the edit op id (an
  # op id determines its body in the real system) whose order disagrees with the op
  # id order, so a merge that broke height ties by body rather than op id fails.
  # Edits and deletes may target any pool id, including one this list has not
  # inserted (a delete or edit delivered before its insert).
  @pool for k <- 0..3, do: {"e#{k}", "v#{k}", {rem(k * 3, 4), "e#{k}"}}
  # Edit op id -> body; body order ("x" < "y" < "z") disagrees with op id order.
  @edit_bodies %{"op-a" => "y", "op-b" => "z", "op-c" => "x"}

  defp pool_entry(k), do: Enum.at(@pool, k)

  defp list_steps_gen, do: list_of(list_step(), max_length: 14)

  defp list_step do
    k = integer(0..3)

    one_of([
      tuple({constant(:insert), k}),
      tuple({constant(:edit), k, integer(0..3), member_of(Map.keys(@edit_bodies))}),
      tuple({constant(:delete), k})
    ])
  end

  defp build_list(steps) do
    Enum.reduce(steps, CausalList.new(), fn
      {:insert, k}, acc ->
        {id, value, sort_key} = pool_entry(k)
        CausalList.insert(acc, id, value, sort_key)

      {:edit, k, height, edit_id}, acc ->
        {id, _value, _sort_key} = pool_entry(k)
        CausalList.edit(acc, id, Map.fetch!(@edit_bodies, edit_id), {height, edit_id})

      {:delete, k}, acc ->
        {id, _value, _sort_key} = pool_entry(k)
        CausalList.delete(acc, id)
    end)
  end

  # Independent model of the list a set of steps denotes: inserted, never-deleted
  # ids in `{sort_key, id}` order, each showing the body of its greatest
  # `{height, edit_op_id}` edit or else its inserted value.
  defp model_value(steps) do
    deleted = for {:delete, k} <- steps, into: MapSet.new(), do: k
    inserted = for {:insert, k} <- steps, not MapSet.member?(deleted, k), uniq: true, do: k

    inserted
    |> Enum.map(&{&1, pool_entry(&1)})
    |> Enum.sort_by(fn {_k, {id, _value, sort_key}} -> {sort_key, id} end)
    |> Enum.map(fn {k, {_id, value, _sort_key}} ->
      case for({:edit, ^k, height, edit_id} <- steps, do: {height, edit_id}) do
        [] -> value
        tags -> Map.fetch!(@edit_bodies, tags |> Enum.max() |> elem(1))
      end
    end)
  end

  property "CausalList.merge is commutative, associative, idempotent (whole structure)" do
    check all(sa <- list_steps_gen(), sb <- list_steps_gen(), sc <- list_steps_gen()) do
      [a, b, c] = Enum.map([sa, sb, sc], &build_list/1)

      assert CausalList.value(CausalList.merge(a, b)) == CausalList.value(CausalList.merge(b, a))
      assert CausalList.merge(a, b) == CausalList.merge(b, a)

      left = CausalList.merge(CausalList.merge(a, b), c)
      right = CausalList.merge(a, CausalList.merge(b, c))
      assert CausalList.value(left) == CausalList.value(right)
      assert left == right

      assert CausalList.value(CausalList.merge(a, a)) == CausalList.value(a)
      assert CausalList.merge(a, a) == a
    end
  end

  property "CausalList value and merge match the model of the union of edits, deletes and inserts" do
    check all(sa <- list_steps_gen(), sb <- list_steps_gen()) do
      assert CausalList.value(build_list(sa)) == model_value(sa)

      assert CausalList.value(CausalList.merge(build_list(sa), build_list(sb))) ==
               model_value(sa ++ sb)
    end
  end

  test "CausalList breaks an equal-height edit race by edit op id, not by body" do
    base = CausalList.insert(CausalList.new(), "p", "original", {0, "p"})
    left = CausalList.edit(base, "p", "z", {1, "op-a"})
    right = CausalList.edit(base, "p", "a", {1, "op-z"})

    assert CausalList.value(CausalList.merge(left, right)) == ["a"]
    assert CausalList.value(CausalList.merge(right, left)) == ["a"]
  end

  test "CausalList edit, delete and delete-before-insert take effect across a merge" do
    base = CausalList.insert(CausalList.new(), "p", "original", {0, "p"})
    edited = CausalList.edit(base, "p", "edited", {1, "edited"})
    deleted = CausalList.delete(base, "p")

    assert CausalList.value(CausalList.merge(base, edited)) == ["edited"]
    assert CausalList.value(CausalList.merge(base, deleted)) == []
    assert CausalList.value(CausalList.merge(edited, deleted)) == []

    tombstone_first =
      CausalList.new() |> CausalList.delete("p") |> CausalList.insert("p", "late", {0, "p"})

    assert CausalList.value(tombstone_first) == []
    assert CausalList.value(CausalList.merge(CausalList.new(), tombstone_first)) == []
  end

  property "CausalList orders by sort key (causal height) regardless of insert order" do
    check all(
            entries <-
              uniq_list_of({integer(0..50), string(:alphanumeric, min_length: 1, max_length: 5)},
                min_length: 1,
                max_length: 8
              )
          ) do
      tagged = Enum.with_index(entries)

      list =
        tagged
        |> Enum.shuffle()
        |> Enum.reduce(CausalList.new(), fn {{height, value}, i}, acc ->
          CausalList.insert(acc, "id#{i}", value, {height, "id#{i}"})
        end)

      expected =
        tagged
        |> Enum.sort_by(fn {{height, _value}, i} -> {{height, "id#{i}"}, "id#{i}"} end)
        |> Enum.map(fn {{_height, value}, _i} -> value end)

      assert CausalList.value(list) == expected
    end
  end
end
