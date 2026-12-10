defmodule JudgeDifferential.PlantedPeer do
  @moduledoc """
  A test double for the second runtime, chosen with `--peer planted`. It calls the BEAM
  judge and then changes the answer for the six `planted` cases, one per kind of
  difference. It goes through the same runner and exit path as the Node peer, so the
  harness is shown to report a difference before it is trusted to report none.
  """

  alias JudgeDifferential.Corpus

  @spec kinds() :: [String.t()]
  def kinds, do: Corpus.planted_kinds()

  @doc "Change the BEAM report lines for the planted cases; leave every other line alone."
  @spec transform([map()]) :: [map()]
  def transform(lines) do
    Enum.flat_map(lines, fn line ->
      case String.split(line["case"], "/") do
        ["planted", kind, _] -> plant(kind, line)
        _ -> [line]
      end
    end)
  end

  defp plant("decode", line) do
    [put_in(line, ["frames", Access.at(0), "admit"], not hd(line["frames"])["admit"])]
  end

  defp plant("verdict", line) do
    [Map.update!(line, "ops", &flip_one(&1, :verdict))]
  end

  defp plant("reason", line) do
    [Map.update!(line, "ops", &flip_one(&1, :reason))]
  end

  defp plant("state", line), do: [put_in(line, ["state", "digest"], String.duplicate("0", 64))]
  defp plant("crash", line), do: [%{line | "crash" => "analyze"}]
  defp plant("no_result", _line), do: []

  defp flip_one(ops, :verdict) do
    id = ops |> Map.keys() |> Enum.sort() |> hd()
    Map.update!(ops, id, &%{&1 | "verdict" => other_verdict(&1["verdict"])})
  end

  defp flip_one(ops, :reason) do
    id =
      ops
      |> Enum.filter(fn {_id, v} -> v["verdict"] == "quarantined" end)
      |> Enum.map(&elem(&1, 0))
      |> Enum.sort()
      |> hd()

    Map.update!(ops, id, &%{&1 | "reason" => "planted_reason"})
  end

  defp other_verdict("honoured"), do: "quarantined"
  defp other_verdict(_), do: "honoured"
end
