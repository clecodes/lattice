defmodule Treehouse.Thread do
  @moduledoc """
  Text posts with causal author lineage, irreversible tombstones and archive.

  Every command is judged against only its own honored causal history. The
  moderator role guards the complete moderation/archive command. References,
  transport routes and capacity slots belong to the containing Space/catalog;
  archiving this log never removes them.
  """

  use Lattice.Replica

  alias Lattice.Op

  state do
    field(:title, merge: :lww, default: "")
    field(:posts, merge: :causal_list)
    field(:moderation, authority: :moderator, default: nil)
    field(:archived, authority: :moderator, default: false)
  end

  command(:create_thread, [:title],
    do: [{:title, {:write, text!(title)}}, {:moderation, {:write, "create_thread"}}]
  )

  command(:post, [:text], do: [{:posts, {:append, text!(text)}}])
  command(:author_edit, [:post_id, :target_id, :text], do: edit(post_id, target_id, text))
  command(:author_tombstone, [:post_id, :target_id], do: tombstone(post_id, target_id))

  command(:moderator_tombstone, [:post_id, :target_id],
    do: tombstone(post_id, target_id) ++ [{:moderation, {:write, post_id}}]
  )

  command(:archive_thread, [], do: [{:archived, {:write, true}}])

  @doc false
  # What `command_op_status/3` asks of a causal past, kept up to date by the judge
  # so that no command walks or scans it again. Each part mirrors one walk below.
  #
  #   * `archived`, `tombstoned` - from the honored archives and tombstones.
  #   * `gaps` - for an edit whose target lineage was not all there when it was added, an op
  #     that was missing from it, with every link before that op there. The op may have been
  #     added since, so `whole?/4` goes on from it; adding an edit never does.
  @spec causal_index() :: map()
  def causal_index,
    do: %{archived: false, tombstoned: MapSet.new(), gaps: %{}}

  @doc false
  @spec causal_index(map(), Op.id(), atom(), %{Op.id() => Op.t()}) :: map()
  def causal_index(index, id, verdict, visible_ops) do
    op = Map.fetch!(visible_ops, id)
    index = if verdict == :honored, do: note_honored(index, op), else: index

    case op do
      # A malformed signed edit ends a lineage: its arguments did not become product semantics.
      %Op{kind: :command, body: {:author_edit, [post, previous, _]}}
      when verdict != :malformed_command ->
        note_gap(index, id, previous, post, visible_ops)

      _ ->
        index
    end
  end

  defp note_honored(index, %Op{kind: :command, body: {:archive_thread, []}}),
    do: %{index | archived: true}

  defp note_honored(index, %Op{kind: :command, body: {command, [post, _]}})
       when command in [:author_tombstone, :moderator_tombstone],
       do: %{index | tombstoned: MapSet.put(index.tombstoned, post)}

  defp note_honored(index, _op), do: index

  defp note_gap(index, _id, post, post, _visible_ops), do: index

  defp note_gap(index, id, previous, _post, visible_ops)
       when not is_map_key(visible_ops, previous),
       do: %{index | gaps: Map.put(index.gaps, id, previous)}

  # The target may be another post's edit, which ends this lineage whatever its own gap.
  defp note_gap(index, id, previous, post, visible_ops) do
    case {visible_ops[previous], index.gaps} do
      {%Op{kind: :command, body: {:author_edit, [^post, _, _]}}, %{^previous => missing}} ->
        %{index | gaps: Map.put(index.gaps, id, missing)}

      _ ->
        index
    end
  end

  # Whether the lineage of a command on `post` that targets `id` is all in `visible_ops`. It
  # ends at the post; an edit of the same post carries it on, and anything else ends it.
  defp whole?(_index, post, post, _visible_ops), do: true

  defp whole?(index, id, post, visible_ops) do
    case visible_ops do
      %{^id => %Op{kind: :command, body: {:author_edit, [^post, _, _]}}} ->
        case index.gaps do
          %{^id => missing} -> whole?(index, missing, post, visible_ops)
          _ -> true
        end

      %{^id => _other} ->
        true

      _missing ->
        false
    end
  end

  defp edit(post, target, text) when is_binary(post) and is_binary(target) do
    text!(target)
    [{:posts, {:edit, text!(post), text!(text)}}]
  end

  defp tombstone(post, target) when is_binary(post) and is_binary(target) do
    text!(target)
    [{:posts, {:delete, text!(post)}}]
  end

  defp text!(text) when is_binary(text) do
    if String.valid?(text), do: text, else: raise(ArgumentError, "Treehouse text must be UTF-8")
  end

  defp text!(_), do: raise(ArgumentError, "Treehouse text must be text")

  def command_op_status(%Op{body: {:post, [_]}}, _visible, context), do: archive_status(context)

  def command_op_status(%Op{body: {command, [post, target | _]}} = op, visible, context)
      when command in [:author_edit, :author_tombstone, :moderator_tombstone] do
    {whole?, targets} = lineage(target, post, context)

    cond do
      not whole? or Enum.any?(targets, &(not MapSet.member?(visible, &1))) ->
        {:error, :application_target_not_visible}

      Enum.any?(targets, &(context.verdicts[&1] != :honored)) ->
        {:error, :application_target_quarantined}

      not valid_lineage?(targets, post, op.replica, context.visible_ops) ->
        {:error, :application_wrong_target}

      command != :moderator_tombstone and context.visible_ops[post].author != op.author ->
        {:error, :application_wrong_author}

      tombstoned?(post, context) ->
        {:error, :application_already_tombstoned}

      command == :moderator_tombstone ->
        :ok

      true ->
        archive_status(context)
    end
  end

  def command_op_status(_op, _visible, _context), do: :ok

  # The ops a command on `post` that targets `target` is judged on, and whether they are all
  # there. With the index that is the post and the target alone: an honored target edit was
  # itself judged on every earlier edit it leads back to, and a refused one refuses this
  # command whatever they are.
  defp lineage(target, post, %{causal_index: index} = context) do
    {whole?(index, target, post, context.visible_ops), MapSet.new([post, target])}
  end

  # A context built without the index is walked and scanned instead.
  defp lineage(target, post, context) do
    {true,
     lineage_targets(target, post, context.visible_ops, context.verdicts, MapSet.new([post]))}
  end

  defp lineage_targets(target, post, ops, verdicts, seen) do
    if MapSet.member?(seen, target) do
      seen
    else
      seen = MapSet.put(seen, target)

      case ops[target] do
        %Op{kind: :command, body: {:author_edit, [^post, previous, _]}} ->
          # A malformed signed command stays in history, but its arguments did
          # not become product semantics. Its causal verdict is already final;
          # do not rescan every earlier message body on each lineage hop.
          if verdicts[target] != :malformed_command do
            lineage_targets(previous, post, ops, verdicts, seen)
          else
            seen
          end

        _ ->
          seen
      end
    end
  end

  defp valid_lineage?(targets, post, replica, ops) do
    match?(%Op{replica: ^replica, kind: :command, body: {:post, [_]}}, ops[post]) and
      Enum.all?(targets, fn
        ^post ->
          true

        id ->
          match?(
            %Op{replica: ^replica, kind: :command, body: {:author_edit, [^post, _, _]}},
            ops[id]
          )
      end)
  end

  defp tombstoned?(post, %{causal_index: index}), do: MapSet.member?(index.tombstoned, post)

  defp tombstoned?(post, context) do
    Enum.any?(context.visible_ops, fn
      {id, %Op{kind: :command, body: {command, [^post, _]}}}
      when command in [:author_tombstone, :moderator_tombstone] ->
        context.verdicts[id] == :honored

      _ ->
        false
    end)
  end

  defp archive_status(context) do
    if archived?(context), do: {:error, :application_archived_thread}, else: :ok
  end

  defp archived?(%{causal_index: index}), do: index.archived

  defp archived?(context) do
    Enum.any?(context.visible_ops, fn
      {id, %Op{kind: :command, body: {:archive_thread, []}}} ->
        context.verdicts[id] == :honored

      _ ->
        false
    end)
  end
end
