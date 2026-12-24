defmodule Lattice.Replica do
  @moduledoc """
  The Replica DSL.

  A Replica module declares its convergent/authoritative state and the pure
  commands that mutate it. A Replica's *identity* is its op-log; this module
  describes how to interpret that log.

      defmodule Lattice.Demo.Thread do
        use Lattice.Replica

        state do
          field :title, merge: :lww, default: ""
          field :messages, merge: :causal_list
          field :participants, merge: :or_set
          field :locked?, authority: :moderator, default: false
        end

        command :set_title, [:text], do: [{:title, {:write, text}}]
        command :post, [:text],      do: [{:messages, {:append, text}}]
        command :join, [:realm],     do: [{:participants, {:add, realm}}]
        command :leave, [:realm],    do: [{:participants, {:remove, realm}}]
        command :lock, [],           do: [{:locked?, {:write, true}}]
        command :unlock, [],         do: [{:locked?, {:write, false}}]

        ephemeral :typing, [:who],   do: {:typing, who}

        succession :moderator, to: "realm:tab", after: {:dormant_ticks, 3}
      end

  ## Rules

    * **Commands are pure reducers** producing a list of `{field, mutation}` from
      their arguments alone — no state reads, no side effects, no wall clock. This
      is what keeps reduction convergent: a mutation like `{:write, v}` /
      `{:add, e}` / `{:append, v}` is absolute, never relative (no `toggle`).
    * `merge:` selects a CRDT (`:lww | :or_set | :causal_list`).
    * `authority:` marks a serialized field: only the current authority holder's
      command ops may mutate it; everyone else's are queued through the holder or
      quarantined (see `Lattice.Authority`).
    * `ephemeral` declarations are live-only and never produce log ops.
  """

  @type field_name :: atom()
  @type mutation :: {field_name(), term()}

  defmacro __using__(_opts) do
    quote do
      import Lattice.Replica,
        only: [
          state: 1,
          field: 1,
          field: 2,
          command: 3,
          ephemeral: 3,
          succession: 2
        ]

      Module.register_attribute(__MODULE__, :lattice_fields, accumulate: true)
      Module.register_attribute(__MODULE__, :lattice_commands, accumulate: true)
      Module.register_attribute(__MODULE__, :lattice_ephemeral, accumulate: true)
      Module.register_attribute(__MODULE__, :lattice_succession, accumulate: true)
      @before_compile Lattice.Replica

      @doc """
      Op-aware command validity hook (ADR 0007). Consulted by
      `Lattice.Authority.validate_command/9` after the `cap_ok` and
      `authority_ok` gates, with the command op and the set of op ids in its
      causal past. Return `:ok` to honor or `{:error, reason}` to quarantine
      (semantic, deps-decidable — the reason must depend only on the op and
      `visible`). Overriding replaces the default entirely, so an override
      must supply its own catch-all `:ok` clause.
      """
      def command_op_status(_op, _visible), do: :ok

      @doc """
      Causal-context command validity hook (Plan 158 Wave A2). The same gate
      as `command_op_status/2`, additionally given `context`: `%{visible_ops:
      %{Op.id() => Op.t()}, verdicts: %{Op.id() => :honored | atom()},
      valid_beacons: [%{op_id: Op.id(), epoch: non_neg_integer()}]}`. Every
      field is restricted to exactly `op`'s causal past and built in
      causal/canonical order; `valid_beacons` projects the existing authority
      judge's accepted beacon records in ascending op-id order. A module that
      also defines `causal_index/0` (an empty index) and `causal_index/4` gets
      `causal_index`, so it need not scan `visible_ops`: the judge folds
      `causal_index(index, op_id, verdict, visible_ops)` over that past, one
      call per op with `visible_ops` holding the ops folded so far (that op
      included). An op may be folded before its dependencies, so the result
      must not depend on the order. The default is
      a compatibility adapter that calls the module's `command_op_status/2`.
      Overriding replaces the default entirely, so an override must supply its
      own catch-all clause.
      """
      def command_op_status(op, visible_ids, _context), do: command_op_status(op, visible_ids)

      @doc """
      Full-frontier command-conflict phase (Plan 158 Wave A2). Runs once per
      analysis, after every op's individual causal verdict is decided, over
      the complete structurally accepted DAG: `ops` (`Op.id() => Op.t()`),
      `verdicts` (`Op.id() => :honored | atom()` — every op's individual
      verdict), and `ancestors` (`Op.id() => MapSet.t(Op.id())`). Returns
      `%{loser_id => reason}`. This is the one phase allowed to compare
      concurrent ops; a returned loser is honored only if this analysis
      individually honored it first — an individually denied op is never
      resurrected into a conflict loser instead. The default declares no
      conflicts.
      """
      def command_conflicts(_ops, _verdicts, _ancestors), do: %{}

      defoverridable command_op_status: 2, command_op_status: 3, command_conflicts: 3
    end
  end

  @doc "Wraps a block of `field/1,2` declarations."
  defmacro state(do: block), do: block

  @doc "Declare a state field with a `merge:` CRDT or `authority:` role."
  defmacro field(name, opts \\ []) do
    quote bind_quoted: [name: name, opts: opts] do
      @lattice_fields {name, Lattice.Replica.__normalize_field__(name, opts)}
    end
  end

  @doc "Declare a pure command: `command :name, [:arg, ...], do: mutations`."
  defmacro command(name, args, do: block) do
    arg_vars = Enum.map(args, fn a -> Macro.var(a, nil) end)

    quote do
      @lattice_commands {unquote(name), unquote(length(args)), unquote(args)}
      def __apply_command__(unquote(name), [unquote_splicing(arg_vars)]) do
        unquote(block)
      end
    end
  end

  @doc "Declare a live-only message constructor (never logged)."
  defmacro ephemeral(name, args, do: block) do
    arg_vars = Enum.map(args, fn a -> Macro.var(a, nil) end)

    quote do
      @lattice_ephemeral {unquote(name), unquote(length(args))}
      def __ephemeral__(unquote(name), [unquote_splicing(arg_vars)]) do
        unquote(block)
      end
    end
  end

  @doc "Declare a succession policy for an authority role."
  defmacro succession(role, opts) do
    quote bind_quoted: [role: role, opts: opts] do
      @lattice_succession {role, Map.new(opts)}
    end
  end

  defmacro __before_compile__(_env) do
    quote do
      @doc false
      def __lattice_fields__, do: Enum.reverse(@lattice_fields)
      @doc false
      def __lattice_commands__, do: Enum.reverse(@lattice_commands)
      @doc false
      def __lattice_ephemeral__, do: Enum.reverse(@lattice_ephemeral)
      @doc false
      def __lattice_succession__, do: Map.new(@lattice_succession)

      @doc false
      def __apply_command__(name, args) do
        raise ArgumentError,
              "#{inspect(__MODULE__)} has no command #{inspect(name)}/#{length(args)}"
      end

      @doc "Build a validated command body `{name, args}` for an op."
      def command_body(name, args) when is_list(args) do
        commands = __lattice_commands__()
        arity = length(args)

        cond do
          # Match on name AND arity, so overloaded command names resolve correctly.
          Enum.any?(commands, fn {n, a, _} -> n == name and a == arity end) ->
            {:ok, {name, args}}

          Enum.any?(commands, fn {n, _a, _} -> n == name end) ->
            arities = for {^name, a, _} <- commands, do: a
            {:error, {:bad_arity, name, expected: arities, got: arity}}

          true ->
            {:error, {:unknown_command, name}}
        end
      end

      @doc "Field spec for `name`, or nil."
      def field_spec(name), do: List.keyfind(__lattice_fields__(), name, 0)

      @doc "The authority role guarding `field`, or nil if convergent."
      def authority_role(field) do
        case field_spec(field) do
          {^field, %{kind: :authority, role: role}} -> role
          _ -> nil
        end
      end
    end
  end

  @doc false
  @spec command_effects(module(), atom(), list()) ::
          {:ok, [mutation()]} | {:error, :malformed_command}
  def command_effects(module, command, args) do
    with {:ok, effects} <- evaluate_command(module, command, args) do
      if is_list(effects) and Enum.all?(effects, &valid_effect?(module, &1)),
        do: {:ok, effects},
        else: {:error, :malformed_command}
    end
  end

  # Signed arguments enter application DSL code here. Its evaluation errors
  # refuse this command; failures in the authority/reducer machinery are not
  # hidden by this boundary.
  defp evaluate_command(module, command, args) do
    {:ok, module.__apply_command__(command, args)}
  rescue
    _error -> {:error, :malformed_command}
  end

  defp valid_effect?(module, {field, mutation}) when is_atom(field) do
    case {module.field_spec(field), mutation} do
      {{^field, %{kind: :authority}}, {:write, _}} -> true
      {{^field, %{crdt: :lww}}, {:write, _}} -> true
      {{^field, %{crdt: :or_set}}, {kind, _}} when kind in [:add, :remove] -> true
      {{^field, %{crdt: :causal_list}}, {kind, _}} when kind in [:append, :insert] -> true
      {{^field, %{crdt: :causal_list}}, {:delete, id}} when is_binary(id) -> true
      {{^field, %{crdt: :causal_list}}, {:edit, id, _}} when is_binary(id) -> true
      _ -> false
    end
  end

  defp valid_effect?(_, _), do: false

  @doc false
  def __normalize_field__(name, opts) do
    if Keyword.has_key?(opts, :authority) and Keyword.has_key?(opts, :merge) do
      raise ArgumentError,
            "field #{inspect(name)}: `authority:` and `merge:` are mutually exclusive"
    end

    cond do
      role = Keyword.get(opts, :authority) ->
        %{kind: :authority, role: role, default: Keyword.get(opts, :default)}

      merge = Keyword.get(opts, :merge) ->
        unless merge in [:lww, :or_set, :causal_list] do
          raise ArgumentError, "unknown merge strategy #{inspect(merge)}"
        end

        %{kind: :crdt, crdt: merge, default: Keyword.get(opts, :default)}

      true ->
        raise ArgumentError, "field needs either merge: or authority:"
    end
  end
end
