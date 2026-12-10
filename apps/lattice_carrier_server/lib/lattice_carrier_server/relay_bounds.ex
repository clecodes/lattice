defmodule LatticeCarrierServer.RelayBounds do
  @moduledoc """
  Pure admission bounds for the client-signed relay.

  Every operation the relay accepts must fit one pull page with the page
  envelope and a full-length continuation cursor, in the encoding the server
  sends. Every relay-enabled log also has a hard cap on bytes, entries and
  quarantine entries. Configuration (`:relay_limits`) can only lower a cap.
  """

  alias Lattice.Carrier.Wire
  alias Lattice.Log

  @page_budget 64_000
  @cursor_budget 512
  @pull_envelope byte_size(Jason.encode!(%{"type" => "ops", "ops" => [], "next_cursor" => %{}})) -
                   2
  # The largest cursor `Holder` emits: today's shape with a uint64 offset.
  @emitted_cursor byte_size(
                    Jason.encode!(%{
                      "version" => 1,
                      "snapshot" => String.duplicate("0", 64),
                      "have" => String.duplicate("0", 64),
                      "offset" => 18_446_744_073_709_551_615,
                      "after" => String.duplicate("0", 43)
                    })
                  )

  @defaults %{
    max_log_bytes: 16 * 1024 * 1024,
    max_log_entries: 4_000,
    max_quarantine_entries: 64
  }

  @type refusal ::
          :op_too_large
          | :op_unencodable
          | :quarantine_full
          | :log_entries_cap
          | :log_bytes_cap

  @doc false
  @spec page_budget() :: pos_integer()
  def page_budget, do: @page_budget

  @doc false
  @spec cursor_budget() :: pos_integer()
  def cursor_budget, do: @cursor_budget

  @doc "Largest encoded operation the relay admits."
  @spec max_op_bytes() :: pos_integer()
  def max_op_bytes, do: @page_budget - @pull_envelope - @cursor_budget

  @doc "Largest stored operation that can still share a page with an emitted cursor."
  @spec max_served_op_bytes() :: pos_integer()
  def max_served_op_bytes, do: @page_budget - @pull_envelope - @emitted_cursor

  @doc false
  @spec emitted_cursor_bytes() :: pos_integer()
  def emitted_cursor_bytes, do: @emitted_cursor

  @doc """
  The size the server would put in a pull page for `op`, or `:unmeasured` for an
  operation the wire encoder refuses (it can never be served).
  """
  @spec encoded_size(Lattice.Op.t()) :: {:ok, non_neg_integer()} | :unmeasured
  def encoded_size(op) do
    case Wire.encode_op_checked(op) do
      {:ok, frame} -> {:ok, byte_size(Jason.encode!(frame))}
      _refused -> :unmeasured
    end
  rescue
    # The encoder raises on a term its listing check let through (a negative
    # integer, a float). Such an operation can never be served either. Only a
    # direct caller can offer one: no delivery stores it, and a log file that
    # holds one is refused at boot as an invalid structure.
    _error -> :unmeasured
  end

  @doc """
  Admit `op` only if it can be served: it encodes for the wire and fits one
  page with a full-length cursor. It cannot arrive unencodable over a socket,
  but a direct `Holder` caller could otherwise store an operation no pull serves.
  """
  @spec admit_op(Lattice.Op.t()) :: :ok | {:error, :op_too_large | :op_unencodable}
  def admit_op(op) do
    case encoded_size(op) do
      {:ok, size} -> if size > max_op_bytes(), do: {:error, :op_too_large}, else: :ok
      :unmeasured -> {:error, :op_unencodable}
    end
  end

  @doc "The effective caps: configuration may lower a default, never raise it."
  @spec limits() :: %{atom() => non_neg_integer()}
  def limits do
    configured = Application.get_env(:lattice_carrier_server, :relay_limits, [])
    configured = if Keyword.keyword?(configured), do: configured, else: []

    Map.new(@defaults, fn {key, default} ->
      case Keyword.get(configured, key, default) do
        value when is_integer(value) and value >= 0 -> {key, min(value, default)}
        _invalid -> {key, default}
      end
    end)
  end

  @doc """
  Check the exact candidate a relay would persist. An unchanged candidate is
  never serialized. A candidate may reach a cap and never pass it.
  """
  @spec candidate_check(Log.t(), Log.t()) :: :ok | {:error, refusal()}
  def candidate_check(log, log), do: :ok

  def candidate_check(current, candidate) do
    limits = limits()
    quarantined = length(candidate.quarantine)

    cond do
      quarantined > length(current.quarantine) and quarantined > limits.max_quarantine_entries ->
        {:error, :quarantine_full}

      map_size(candidate.ops) + quarantined > limits.max_log_entries ->
        {:error, :log_entries_cap}

      byte_size(Log.dump_bytes(candidate)) > limits.max_log_bytes ->
        {:error, :log_bytes_cap}

      true ->
        :ok
    end
  end
end
