defmodule Lattice.Op do
  @moduledoc """
  A single capability-attested operation in a Replica's op-log.

  An `Op` is the atom of Lattice 2.0: a Replica's *identity* is its durable
  append-only set of ops, and every materialization is a pure reduction of that
  set. The `id` is the SHA-256 hash of the canonical encoding of every other
  field, which makes the log a hash-DAG: mutating any field changes the id and
  therefore breaks every descendant that cited the old id in its `deps`.

  ## Fields

    * `id`       — `<<op hash>>`, the content hash (see `canonical_encoding/1`)
    * `replica`  — the Replica log this op belongs to
    * `author`   — Ed25519 public key of the authoring realm
    * `deps`     — causal frontier: ids of direct predecessors this op saw
    * `kind`     — `:command | :authority | :inbox | :tombstone`
    * `body`     — payload term, e.g. `{:post, text}` / `{:transfer, deleg, to}`
    * `cap`      — proof: references into the delegation chain justifying this op
    * `sig`      — Ed25519 signature by `author` over the canonical encoding

  ## Canonical encoding

  The signed/hashed bytes are `Lattice.Canonical` bytes over
  `{replica, author, sorted(deps), kind, body, cap}`. `deps` is sorted so
  frontier order never affects the id. See
  `docs/adr/0001-canonical-encoding.md` for the caveats of this choice.
  """

  alias Lattice.Authority
  alias Lattice.Authority.{ContinuationCertificate, Delegation}
  alias Lattice.Carrier.Wire
  alias Lattice.Identity

  @enforce_keys [:id, :replica, :author, :deps, :kind, :body, :sig]
  defstruct [:id, :replica, :author, :deps, :kind, :body, :cap, :sig]

  # The longest inbox ref `Lattice.Registry` answers (row 787).
  @max_ref_bytes 256

  @doc false
  # The one rule for an inbox ref, shared by the size exemption and `Lattice.Registry`.
  defguard is_inbox_ref(ref) when is_binary(ref) and byte_size(ref) <= @max_ref_bytes

  @type kind :: :command | :authority | :inbox | :tombstone
  @type id :: String.t()
  @type t :: %__MODULE__{
          id: id(),
          replica: String.t(),
          author: Identity.pubkey(),
          deps: [id()],
          kind: kind(),
          body: term(),
          cap: term(),
          sig: binary()
        }

  @doc """
  Build and sign a new op authored by `identity`.

  `deps` is the set of ids the author currently sees as the frontier of the
  replica; it is deduplicated and sorted before hashing so the id is independent
  of frontier ordering.
  """
  @spec new(Identity.t(), String.t(), [id()], kind(), term(), keyword()) :: t()
  def new(%Identity{} = identity, replica, deps, kind, body, opts \\ [])
      when is_binary(replica) and is_list(deps) and
             kind in [:command, :authority, :inbox, :tombstone] do
    cap = Keyword.get(opts, :cap)
    sorted_deps = normalize_deps(deps)
    encoding = canonical_bytes(replica, identity.pub, sorted_deps, kind, body, cap)

    %__MODULE__{
      id: hash(encoding),
      replica: replica,
      author: identity.pub,
      deps: sorted_deps,
      kind: kind,
      body: body,
      cap: cap,
      sig: Identity.sign(identity, encoding)
    }
  end

  @doc """
  `new/6` for an op a peer must admit: refuses an atom name outside the closed carrier
  vocabulary (`Lattice.Carrier.WireVocabulary`) in the body or cap before anything is signed.

  Every peer would refuse a frame naming such an atom, which would strand its descendants as
  pending, so every production path that authors a locally signed op uses this instead of
  `new/6`. `Lattice.Sim` stays on `new/6`: adversarial tests author off-list names through it.

  It likewise refuses, with `{:error, :unportable_integer}`, an integer above 2^53-1 in a
  delegation's `expires_epoch` (row 214), a command's argument list or a cap (row 769,
  `Lattice.Carrier.Wire.portable_integers?/3`), and with `{:error, :unportable_delegation}` a
  delegation whose keys are not 32 bytes or whose signature is not 64
  (`Lattice.Carrier.Wire.portable_delegations?/1`). No carrier admits either as a new op.

  Last, it returns no op whose JSON frame is over
  `Lattice.Carrier.Wire.max_admitted_op_bytes/0` (`{:error, :op_too_large}`, row 787): a relay
  would refuse it. The limit never stops anyone taking access away, so these are authored
  whatever their size, and a relay may refuse them. Each is matched by its whole shape and the
  fixed forms of its terms, so the same tag with any other shape is limited like content. An
  id is 32 bytes in unpadded base64url, a role an atom other than `nil` and the booleans, a
  tick an integer in the uint64 range, a certificate a map of exactly `:claim` (a map) and
  `:signatures` (32-byte witnesses in order, each once, with 64-byte signatures), and a
  delegation one `Delegation.valid_sig?/1` accepts for this replica. Its cap has to be `nil`
  or an id:

    * any `:tombstone` op, whatever its body;
    * the authority forms `{:revoke, id}`, `{:transfer, role, delegation, tick}`,
      `{:succeed, role, delegation, proof}`, whose proof is a tick, `{:witnessed, certificate}`
      or `{:continuation_v1, certificate}`, and `{:beacon, epoch}` with or without a
      certificate;
    * a command `{name, args}`, with its declared number of arguments in the forms its judge
      reads (ids for a tombstone or invitation; a 32-byte key, an id and a 64-byte signature for
      a custody transfer; a map and two 64-byte signatures for a key replacement), that removes a member, a
      neighbour, a listing or content, retires a catalog key, closes or locks something, or
      hands custody on (`:revoke_invitation`, `:remove_member`, `:leave`, `:drop_neighbor`,
      `:delist_tool`, `:author_tombstone`, `:moderator_tombstone`, `:delete_message`,
      `:replace_catalog_v1`, `:archive_thread`, `:close_matter`, `:lock`, `:custody_transfer`);
    * the two fixed-size inbox receipts `{:delivered, id}` and `{:response, ref}`, without which
      the same message would be handled again. A `ref` is a binary of at most 256 bytes;
      `Lattice.Registry` ignores a request with any other. A `{:response, ref, result}` carries
      its result and is limited like any content.
  """
  @spec authored(Identity.t(), String.t(), [id()], kind(), term(), keyword()) ::
          {:ok, t()}
          | {:error, :unknown_atom | :unportable_integer | :unportable_delegation | :op_too_large}
  def authored(%Identity{} = identity, replica, deps, kind, body, opts \\ [])
      when is_binary(replica) and is_list(deps) and
             kind in [:command, :authority, :inbox, :tombstone] do
    cap = Keyword.get(opts, :cap)

    cond do
      not (Wire.listed_term?(body) and Wire.listed_term?(cap)) ->
        {:error, :unknown_atom}

      not (Wire.portable_leases?(body) and Wire.portable_leases?(cap) and
               Wire.portable_integers?(kind, body, cap)) ->
        {:error, :unportable_integer}

      not (Wire.portable_delegations?(body) and Wire.portable_delegations?(cap)) ->
        {:error, :unportable_delegation}

      true ->
        admitted_size(new(identity, replica, deps, kind, body, opts))
    end
  end

  # An operation with no frame to measure (the encoders raise on some terms) is returned as
  # before; the relay and the pull encoder refuse it where they already did.
  defp admitted_size(%__MODULE__{} = op) do
    if not size_exempt?(op) and frame_bytes(op) > Wire.max_admitted_op_bytes(),
      do: {:error, :op_too_large},
      else: {:ok, op}
  end

  # The one rule for what the size limit never refuses (see `authored/6`): the shapes and the
  # fixed forms of their terms, not the tags. The TypeScript client holds the same table in `codec.ts`; both suites check theirs
  # against `clients/lattice-client/test/support/size_exempt_shapes.json`.
  # Each command with the form of each of its arguments. `:any` is one no judge reads, or one
  # that only some module using the name reads.
  @size_exempt_commands %{
    archive_thread: [],
    author_tombstone: [:id, :id],
    close_matter: [],
    custody_transfer: [:key, :id, :signature],
    delete_message: [:any],
    delist_tool: [:any],
    drop_neighbor: [:any],
    leave: [:any],
    lock: [],
    moderator_tombstone: [:id, :id],
    remove_member: [:any],
    replace_catalog_v1: [:claim, :signature, :signature],
    revoke_invitation: [:id]
  }

  # No judge reads any other form of cap on these, and it would ride past the limit with them.
  defp size_exempt?(%__MODULE__{cap: cap} = op),
    do: (is_nil(cap) or id?(cap)) and exempt_shape?(op)

  # The judge honours a root's tombstone-kind op whatever its body says.
  defp exempt_shape?(%__MODULE__{kind: :tombstone}), do: true
  defp exempt_shape?(%__MODULE__{kind: :authority, body: {:revoke, id}}), do: id?(id)

  # The judge refuses a transfer whose tick is not one, and a succession proof of any other form.
  defp exempt_shape?(
         %__MODULE__{kind: :authority, body: {:transfer, role, delegation, tick}} = op
       ),
       do: role?(role) and delegation?(delegation, op.replica) and Authority.valid_tick?(tick)

  defp exempt_shape?(
         %__MODULE__{kind: :authority, body: {:succeed, role, delegation, proof}} = op
       ),
       do: role?(role) and delegation?(delegation, op.replica) and proof?(proof)

  defp exempt_shape?(%__MODULE__{kind: :authority, body: {:beacon, epoch}}),
    do: Authority.valid_tick?(epoch)

  defp exempt_shape?(%__MODULE__{kind: :authority, body: {:beacon, epoch, certificate}}),
    do: Authority.valid_tick?(epoch) and certificate?(certificate)

  defp exempt_shape?(%__MODULE__{kind: :inbox, body: {:delivered, id}}), do: id?(id)
  defp exempt_shape?(%__MODULE__{kind: :inbox, body: {:response, ref}}), do: is_inbox_ref(ref)

  defp exempt_shape?(%__MODULE__{kind: :command, body: {name, args}}) when is_list(args),
    do: not List.improper?(args) and forms?(Map.get(@size_exempt_commands, name), args)

  defp exempt_shape?(_op), do: false

  defp forms?(nil, _args), do: false

  defp forms?(forms, args),
    do: length(forms) == length(args) and Enum.all?(Enum.zip(forms, args), &form?/1)

  defp form?({:any, _value}), do: true
  defp form?({:id, value}), do: id?(value)
  defp form?({:key, value}), do: match?(<<_::binary-size(32)>>, value)
  defp form?({:signature, value}), do: match?(<<_::binary-size(64)>>, value)
  defp form?({:claim, value}), do: is_map(value) and not is_struct(value)

  # The form every op id and delegation id has: 32 bytes in unpadded base64url.
  defp id?(id), do: ContinuationCertificate.id?(id)

  defp role?(role), do: is_atom(role) and not is_nil(role) and not is_boolean(role)

  # The judge's own rule for the delegation, and the two things it then asks of its place.
  defp delegation?(%Delegation{replica: replica} = delegation, replica),
    do:
      Delegation.valid_sig?(delegation) and
        (is_nil(delegation.parent_id) or id?(delegation.parent_id))

  defp delegation?(_delegation, _replica), do: false

  defp proof?({tag, certificate}) when tag in [:witnessed, :continuation_v1],
    do: certificate?(certificate)

  defp proof?(tick), do: Authority.valid_tick?(tick)

  # The form all three certificate judges require, down to their signature entries in witness
  # order. What the claim holds is theirs to judge: a beacon claim lists the whole frontier.
  defp certificate?(%{claim: claim, signatures: signatures} = certificate),
    do:
      not is_struct(certificate) and map_size(certificate) == 2 and form?({:claim, claim}) and
        is_list(signatures) and Enum.all?(signatures, &signature_entry?/1) and
        ordered_witnesses?(signatures)

  defp certificate?(_certificate), do: false

  defp signature_entry?(%{witness: witness, signature: signature} = entry),
    do: map_size(entry) == 2 and form?({:key, witness}) and form?({:signature, signature})

  defp signature_entry?(_entry), do: false

  defp ordered_witnesses?(signatures) do
    witnesses = Enum.map(signatures, & &1.witness)
    witnesses == witnesses |> Enum.sort() |> Enum.uniq()
  end

  defp frame_bytes(op) do
    case Wire.encode_op_checked(op) do
      {:ok, frame} -> byte_size(Jason.encode!(frame))
      {:error, _reason} -> 0
    end
  rescue
    _error -> 0
  end

  @doc "Recompute the canonical encoding (the signed/hashed bytes) of an op."
  @spec canonical_encoding(t()) :: binary()
  def canonical_encoding(%__MODULE__{} = op) do
    canonical_bytes(op.replica, op.author, normalize_deps(op.deps), op.kind, op.body, op.cap)
  end

  @doc """
  Verify an op is internally consistent: its id matches its content hash and its
  signature verifies against its declared author. This is the tamper check run
  at sync time (behavior 4).
  """
  @spec valid?(t()) :: boolean()
  def valid?(%__MODULE__{} = op) do
    encoding = canonical_encoding(op)
    op.id == hash(encoding) and Identity.verify(op.author, encoding, op.sig)
  rescue
    ArgumentError -> false
  end

  @doc "Recompute what an op's id *should* be from its content (ignoring the stored id)."
  @spec recompute_id(t()) :: id()
  def recompute_id(%__MODULE__{} = op), do: hash(canonical_encoding(op))

  @doc "Deduplicate and sort a dependency list deterministically."
  @spec normalize_deps([id()]) :: [id()]
  def normalize_deps(deps) when is_list(deps), do: deps |> Enum.uniq() |> Enum.sort()

  defp canonical_bytes(replica, author, deps, kind, body, cap) do
    Lattice.Canonical.op_bytes(replica, author, deps, kind, body, cap)
  end

  defp hash(bytes) do
    :crypto.hash(:sha256, bytes) |> Base.url_encode64(padding: false)
  end
end
