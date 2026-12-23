defmodule LatticeCarrierServer.RelayBounds do
  @moduledoc """
  Pure admission bounds for the client-signed relay.

  Every operation the relay accepts must fit one pull page with the page
  envelope and a full-length continuation cursor, in the encoding the server
  sends. Every relay-enabled log also has a hard cap on stored bytes, on the wire
  bytes a pull serves, on entries and on quarantine entries. Configuration
  (`:relay_limits`) can only lower a cap.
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

  # A client reads a log in pages and stops after a fixed number of them (the TypeScript
  # client reads 1,024). A page is closed when the next operation does not fit, so any two
  # consecutive pages together carry more than `@page_slack` bytes of operations: the page
  # budget less the envelope, the largest cursor and one separator per operation (an
  # operation is over 248 bytes, so a page holds fewer than 256). A log of at most
  # `@pull_pages / 2` times that many wire bytes is therefore read in fewer than
  # `@pull_pages` pages, whatever the sizes of its operations.
  @page_slack @page_budget - @pull_envelope - @emitted_cursor - 256
  @pull_pages 1_000

  @defaults %{
    max_log_bytes: 16 * 1024 * 1024,
    max_log_wire_bytes: div(@pull_pages, 2) * @page_slack,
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
  operation that does not survive the socket's round trip (it can never be
  served to a peer).
  """
  @spec encoded_size(term()) :: {:ok, non_neg_integer()} | :unmeasured
  def encoded_size(op) do
    case wire_round_trip(op) do
      {:ok, _frame, bytes} -> {:ok, bytes}
      _refused -> :unmeasured
    end
  end

  @doc """
  The socket's own round trip: encode for the wire, as JSON, back from JSON, and
  decode as a peer would. Only an operation that comes back decoded with the same
  id can be served. `decode_op/1` refuses shapes the encoders let through (a body
  nested past the wire depth, non-list deps, a non-binary id). A legacy
  `Lattice.Canonical.Atom` name decodes to the atom, so the structs are not
  compared; the content is: the decoded operation must hash to what the original
  hashes to, since `decode_op/1` copies the id from the frame and a peer recomputes
  it. A raise anywhere is the same refusal.
  """
  @spec wire_round_trip(term()) :: {:ok, map(), non_neg_integer()} | {:error, :unknown_atom}
  def wire_round_trip(%Lattice.Op{id: id} = op) do
    with {:ok, frame} <- Wire.encode_op_checked(op),
         json = Jason.encode!(frame),
         {:ok, %Lattice.Op{id: ^id} = decoded} <- Wire.decode_op(Jason.decode!(json)),
         true <- Lattice.Op.recompute_id(decoded) == Lattice.Op.recompute_id(op) do
      {:ok, frame, byte_size(json)}
    else
      _refused -> {:error, :unknown_atom}
    end
  rescue
    _error -> {:error, :unknown_atom}
  end

  def wire_round_trip(_term), do: {:error, :unknown_atom}

  @doc """
  The wire frame for `op` and its size as JSON, or the encoder's refusal. Both
  encoders raise on some terms the listing check lets through: a negative
  integer, a float, a delegation with a malformed field, a string that is not
  UTF-8. A validly signed stored operation can hold one, so a raise is the same
  refusal here and neither a relay nor a read stops the holder. A pull page uses
  this, not `wire_round_trip/1`, so a read does not decode every operation.
  """
  @spec encode_checked(Lattice.Op.t()) ::
          {:ok, map(), non_neg_integer()} | {:error, :unknown_atom}
  def encode_checked(op) do
    with {:ok, frame} <- Wire.encode_op_checked(op) do
      {:ok, frame, byte_size(Jason.encode!(frame))}
    end
  rescue
    _error -> {:error, :unknown_atom}
  end

  @doc """
  Admit `op` only if it can be served and read: it survives the socket's round
  trip, fits one page with a full-length cursor, and has the portable shape every
  client reads (`Wire.portable_admission?/1`, row 769). It cannot arrive
  unencodable over a socket, but a direct `Holder` caller could otherwise store
  an operation no pull serves. A stored operation is never measured by the
  portable rule, so a log that already holds one keeps serving.
  """
  @spec admit_op(term()) :: :ok | {:error, :op_too_large | :op_unencodable}
  def admit_op(op) do
    case encoded_size(op) do
      {:ok, size} ->
        cond do
          size > max_op_bytes() -> {:error, :op_too_large}
          not Wire.portable_admission?(op) -> {:error, :op_unencodable}
          true -> :ok
        end

      :unmeasured ->
        {:error, :op_unencodable}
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
  The wire bytes a pull serves for the operations of `log`: the sum of the sizes a page
  counts. An operation the wire cannot encode adds nothing (it blocks the relay at start).
  """
  @spec wire_bytes(Log.t()) :: non_neg_integer()
  def wire_bytes(log), do: sum_wire(Map.values(log.ops))

  @doc "`wire_bytes` of `current` plus the operations `candidate` adds to it."
  @spec wire_bytes_after(Log.t(), Log.t(), non_neg_integer()) :: non_neg_integer()
  def wire_bytes_after(log, log, wire_bytes), do: wire_bytes

  def wire_bytes_after(current, candidate, wire_bytes) do
    added = for {id, op} <- candidate.ops, not is_map_key(current.ops, id), do: op
    wire_bytes + sum_wire(added)
  end

  defp sum_wire(ops) do
    Enum.reduce(ops, 0, fn op, sum ->
      case encode_checked(op) do
        {:ok, _frame, bytes} -> sum + bytes
        _refused -> sum
      end
    end)
  end

  @doc """
  Check the exact candidate a relay would persist. `wire_bytes` is the holder's running
  `wire_bytes/1` of `current`. An unchanged candidate is never serialized. A candidate may
  reach a cap and never pass it.
  """
  @spec candidate_check(Log.t(), Log.t(), non_neg_integer()) :: :ok | {:error, refusal()}
  def candidate_check(log, log, _wire_bytes), do: :ok

  def candidate_check(current, candidate, wire_bytes) do
    limits = limits()
    quarantined = length(candidate.quarantine)

    cond do
      quarantined > length(current.quarantine) and quarantined > limits.max_quarantine_entries ->
        {:error, :quarantine_full}

      map_size(candidate.ops) + quarantined > limits.max_log_entries ->
        {:error, :log_entries_cap}

      wire_bytes_after(current, candidate, wire_bytes) > limits.max_log_wire_bytes ->
        {:error, :log_bytes_cap}

      byte_size(Log.dump_bytes(candidate)) > limits.max_log_bytes ->
        {:error, :log_bytes_cap}

      true ->
        :ok
    end
  end
end
