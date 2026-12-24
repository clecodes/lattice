defmodule LatticeCarrierServer.Source do
  @moduledoc """
  Which source a request came from, for the per-source limits of the demo relay.

  Without `:lattice_carrier_server, :source_header` the source is the socket peer
  address. With it, the relay sits behind a local proxy that sets that header:
  the header is read only when the direct peer is loopback, and a missing,
  repeated or unparseable value is the one bucket `:unknown`. A peer that is not
  loopback is always its own address. IPv4 is keyed by the full address, IPv6
  by its /64.

  The key is a rate-limit bucket, not an identity, and grants nothing.
  """

  @type t :: String.t() | :unknown

  @doc "Whether the relay was told which header names its visitors."
  @spec configured?() :: boolean()
  def configured?, do: Application.get_env(:lattice_carrier_server, :source_header) != nil

  @doc "The source key of a Cowboy request."
  @spec of(:cowboy_req.req()) :: t()
  def of(req) do
    {peer, _port} = :cowboy_req.peer(req)
    peer = unmap(peer)

    case Application.get_env(:lattice_carrier_server, :source_header) do
      name when is_binary(name) ->
        if loopback?(peer), do: from_header(req, String.downcase(name)), else: key(peer)

      _unset ->
        key(peer)
    end
  end

  # A comma-joined value (a repeated header) does not parse, so it is `:unknown`.
  defp from_header(req, name) do
    with value when is_binary(value) <- :cowboy_req.header(name, req),
         {:ok, address} <- :inet.parse_strict_address(:binary.bin_to_list(value)) do
      key(unmap(address))
    else
      _unusable -> :unknown
    end
  end

  # An IPv4-mapped IPv6 address is the IPv4 address it carries, or every mapped
  # address would share one /64.
  defp unmap({0, 0, 0, 0, 0, 0xFFFF, high, low}),
    do: {div(high, 256), rem(high, 256), div(low, 256), rem(low, 256)}

  defp unmap(address), do: address

  defp loopback?({127, _, _, _}), do: true
  defp loopback?({0, 0, 0, 0, 0, 0, 0, 1}), do: true
  defp loopback?(_address), do: false

  defp key({_, _, _, _} = address), do: "v4:" <> text(address)

  defp key({a, b, c, d, _, _, _, _}), do: "v6:" <> text({a, b, c, d, 0, 0, 0, 0}) <> "/64"

  defp text(address), do: address |> :inet.ntoa() |> List.to_string()
end
