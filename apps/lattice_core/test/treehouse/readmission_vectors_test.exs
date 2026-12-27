defmodule Treehouse.ReadmissionVectorsTest do
  use ExUnit.Case, async: true

  alias Treehouse.ReadmissionVectors

  setup_all do
    {:ok, vector: ReadmissionVectors.build()}
  end

  defp log_of(vector, label), do: Enum.find(vector.logs, &(&1.label == label))

  test "a removed member admitted again posts under the new grant only", %{vector: vector} do
    %{steps: steps, delegationIds: ids} = vector
    space = log_of(vector, "space")
    thread = log_of(vector, "thread")

    assert space.reasons == %{}
    assert space.members == [vector.pubkeys["member"]]
    assert ids.grant2 != ids.grant1

    assert vector.expiresEpoch == ReadmissionVectors.expires_epoch(steps.invite2.id)
    assert vector.expiresEpoch >= 9_007_199_254_740_991 - Integer.pow(2, 48) + 1

    assert thread.reasons == %{
             steps.p2.id => "revoked_capability",
             steps.p4.id => "revoked_capability"
           }

    for label <- [:p1, :p3, :grant2] do
      assert Enum.any?(thread.frames, &(&1["id"] == steps[label].id)), "#{label} is exported"
    end
  end

  test "the committed corpus is exactly what the exporter produces" do
    committed =
      Path.expand(
        "../../../../clients/lattice-client/test/vectors/treehouse_readmission/readmission.json",
        __DIR__
      )

    assert ReadmissionVectors.encode() == ReadmissionVectors.encode()

    assert File.read!(committed) == ReadmissionVectors.encode(),
           "regenerate with: MIX_ENV=test mix run -e " <>
             ~s|'Treehouse.ReadmissionVectors.write("clients/lattice-client/test/vectors")'|
  end
end
