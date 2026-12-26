defmodule Treehouse.Space do
  @moduledoc """
  Treehouse's signed Space membership and Thread references, interpreted locally.

  These domain facts do not issue another replica's capabilities or transport
  admission. The enrolling application must reconcile those separately. The
  root-only offline profile makes no bounded founder-loss or live catalog claim.
  """

  use Lattice.Replica

  alias Lattice.{Authority, Identity, Log, Op}
  alias Lattice.Authority.{Continuation, ContinuationCertificate, Delegation}
  alias Treehouse.{CatalogBootstrap, Invitation, TransportCatalog}

  @preview_commands [
    :create_space,
    :create_thread,
    :issue_invitation,
    :revoke_invitation,
    :admit_member,
    :remove_member
  ]

  # The root's capability set is final: the continuation pin adds no ops, so rotation and
  # attestation ops are granted at birth. `replace_catalog_v1` is the bounded-admin replacement
  # proposal (plan 316); a Core-honored one is an authorized signed proposal, not a route switch.
  @bounded_genesis_ops @preview_commands ++
                         [:catalog_bootstrap_v1, :attest_member_key_v1, :replace_catalog_v1]
  @bounded_suffix "#authority:bounded-continuation-v1"

  @doc false
  @spec known_continuity_wire_atoms() :: [atom()]
  def known_continuity_wire_atoms do
    [
      :active,
      :admission,
      :attest_member_key_v1,
      :epoch_basis,
      :new_pub,
      :nonce,
      :old_admission,
      :old_membership,
      :old_pub,
      :parents,
      :removed,
      :treehouse,
      :vouchers
    ]
  end

  state do
    field(:name, merge: :lww, default: "")
    field(:members, merge: :or_set)
    field(:threads, merge: :or_set)
    field(:invitations, merge: :causal_list)
    field(:revoked_invitations, merge: :or_set)
    field(:membership_events, merge: :causal_list)
    field(:admin_actions, authority: :admin, default: nil)
    field(:moderator_actions, authority: :moderator, default: nil)
  end

  command(:create_space, [:name],
    do: [{:name, {:write, text!(name)}}, {:admin_actions, {:write, "create_space"}}]
  )

  command(:create_thread, [:replica, :title],
    do: [
      {:threads, {:add, %{"replica" => reference!(replica), "title" => text!(title)}}},
      {:admin_actions, {:write, "create_thread"}}
    ]
  )

  command(:issue_invitation, [:recipient, :threads],
    do: [
      {:invitations, {:append, %{"recipient" => text!(recipient), "threads" => texts!(threads)}}},
      {:admin_actions, {:write, "issue_invitation"}}
    ]
  )

  command(:revoke_invitation, [:invitation_id],
    do: [
      {:revoked_invitations, {:add, text!(invitation_id)}},
      {:admin_actions, {:write, "revoke_invitation"}}
    ]
  )

  command(:admit_member, [:invitation_id, :recipient, :level, :acceptance],
    do: admission(invitation_id, recipient, level, acceptance)
  )

  command(:remove_member, [:recipient],
    do: [
      {:members, {:remove, recipient!(recipient)}},
      {:membership_events, {:append, %{"action" => "remove", "recipient" => recipient}}},
      {:admin_actions, {:write, "remove_member"}}
    ]
  )

  command(:catalog_bootstrap_v1, [:_record],
    do: [{:admin_actions, {:write, "catalog_bootstrap_v1"}}]
  )

  command(:attest_member_key_v1, [:_claim, :_possession, :_vouches],
    do: [{:admin_actions, {:write, "attest_member_key_v1"}}]
  )

  command(:replace_catalog_v1, [:_claim, :_catalog_possession, :_service_possession],
    do: [{:admin_actions, {:write, "replace_catalog_v1"}}]
  )

  @doc "Prepare deterministic root-only creation; pending signed ops are not yet persisted."
  @spec prepare_creation(Identity.t(), String.t(), String.t(), Log.t() | nil) ::
          {:ok, map()} | {:error, atom()}
  def prepare_creation(identity, replica, name, retained \\ nil) do
    name = text!(name)

    replica =
      if Authority.replica_commitment(replica),
        do: replica,
        else: Authority.bind_replica(replica, identity.pub)

    delegation =
      Delegation.genesis(identity, replica, ops: @preview_commands, roles: [:admin, :moderator])

    with {:ok, genesis} <-
           Op.authored(identity, replica, [], :authority, {:genesis, delegation, %{}}),
         {:ok, name_op} <-
           Op.authored(identity, replica, [genesis.id], :command, {:create_space, [name]},
             cap: delegation.id
           ) do
      log = retained || Log.new(replica)

      cond do
        log.replica != replica ->
          {:error, :wrong_replica}

        not valid_retained_log?(log) ->
          {:error, :invalid_retained_log}

        Authority.root(Log.append!(Log.new(replica), genesis)) != identity.pub ->
          {:error, :wrong_root}

        different_initialization?(log, genesis, name_op) ->
          {:error, :different_initialization}

        true ->
          {:ok,
           %{
             replica: replica,
             profile: :legacy_root_only,
             status: initialization(log),
             pending: Enum.reject([genesis, name_op], &Log.has?(log, &1.id))
           }}
      end
    end
  end

  @doc """
  Prepare deterministic bounded-family creation. `nonce_replica` must be exactly
  `replica:treehouse:space:<43-char base64url nonce>`; the bounded authority segment and the
  root commitment are appended here. No continuation is pinned yet.
  """
  @spec prepare_bounded_creation(Identity.t(), String.t(), String.t(), Log.t() | nil) ::
          {:ok, map()} | {:error, atom()}
  def prepare_bounded_creation(identity, nonce_replica, name, retained \\ nil) do
    name = text!(name)

    with {:ok, nonce} <- bounded_nonce(nonce_replica) do
      replica =
        Authority.bind_replica(
          "replica:treehouse:space:" <> nonce <> @bounded_suffix,
          identity.pub
        )

      delegation =
        Delegation.genesis(identity, replica,
          ops: @bounded_genesis_ops,
          roles: [:admin, :moderator]
        )

      with {:ok, genesis} <-
             Op.authored(identity, replica, [], :authority, {:genesis, delegation, %{}}),
           {:ok, name_op} <-
             Op.authored(identity, replica, [genesis.id], :command, {:create_space, [name]},
               cap: delegation.id
             ) do
        bounded_status(identity, replica, genesis, name_op, retained || Log.new(replica))
      end
    end
  end

  defp bounded_status(identity, replica, genesis, name_op, log) do
    with :ok <- if(log.replica == replica, do: :ok, else: {:error, :wrong_replica}),
         {:ok, pins} <- retained_pins(log) do
      # A continuation pin the judge recognizes is not a competing initialization.
      exempt = MapSet.new(pins, & &1.op_id)

      cond do
        Authority.root(Log.append!(Log.new(replica), genesis)) != identity.pub ->
          {:error, :wrong_root}

        different_initialization?(log, genesis, name_op, exempt) ->
          {:error, :different_initialization}

        true ->
          {:ok,
           %{
             replica: replica,
             profile: :bounded_root_only,
             status: initialization(log),
             pending: Enum.reject([genesis, name_op], &Log.has?(log, &1.id))
           }}
      end
    end
  end

  # Complete, authenticated history and pin recognition both come from the judge.
  defp retained_pins(%Log{} = log) do
    case Authority.continuation_pins(log) do
      {:ok, pins} -> {:ok, pins}
      {:error, _} -> {:error, :invalid_retained_log}
    end
  end

  defp retained_pins(_), do: {:error, :invalid_retained_log}

  defp bounded_nonce("replica:treehouse:space:" <> nonce) do
    if ContinuationCertificate.id?(nonce), do: {:ok, nonce}, else: {:error, :invalid_replica}
  end

  defp bounded_nonce(_), do: {:error, :invalid_replica}

  @doc "Author the root's empty-delegation pin genesis carrying the bounded continuation profile."
  @spec prepare_continuation_pin(Identity.t(), Log.t(), map()) :: {:ok, Op.t()} | {:error, atom()}
  def prepare_continuation_pin(identity, %Log{} = log, params) do
    with :ok <- bounded_space(log),
         {:ok, pinned?} <- observe_pin(log),
         :ok <- ready(log),
         :ok <- root(identity, log),
         :ok <- if(pinned?, do: {:error, :continuation_already_pinned}, else: :ok),
         {:ok, profile} <- pin_profile(identity, params) do
      empty = Delegation.genesis(identity, log.replica, ops: [], roles: [], live: false)

      Op.authored(
        identity,
        log.replica,
        Enum.sort(Log.frontier(log)),
        :authority,
        {:genesis, empty, %{__continuation__: profile}}
      )
    end
  end

  # Authenticated, complete history first (the judge's own check); a corrupt log is never signed over.
  defp observe_pin(log) do
    case Authority.continuation_profile(log) do
      {:error, :invalid_verified_history} -> {:error, :invalid_verified_history}
      {:ok, _} -> {:ok, true}
      _ -> {:ok, false}
    end
  end

  # Same question as `root/2` for the early refusal, answered from the replica binding alone.
  defp root_binding(identity, %Log{replica: replica}) do
    [name | _] = String.split(replica, "#root:", parts: 2)

    if Authority.bind_replica(name, identity.pub) == replica,
      do: :ok,
      else: {:error, :not_root}
  end

  defp bounded_space(%Log{replica: replica}) do
    if Continuation.family(replica) == {:bounded, :space},
      do: :ok,
      else: {:error, :not_bounded_space}
  end

  defp ready(log),
    do: if(initialization(log) == :ready, do: :ok, else: {:error, :space_not_ready})

  defp root(identity, log),
    do: if(identity.pub == Authority.root(log), do: :ok, else: {:error, :not_root})

  defp pin_profile(identity, %{nominee: nominee, witnesses: witnesses} = params)
       when is_list(witnesses) do
    profile = %{
      mode: :bounded_continuation,
      version: 1,
      product: :treehouse,
      kind: :space,
      role: :admin,
      nominee: nominee,
      witnesses: Enum.sort(witnesses),
      threshold: params[:threshold],
      max_lease_epochs: params[:max_lease_epochs]
    }

    with {:ok, profile} <- ContinuationCertificate.normalize_policy(profile) do
      cond do
        profile.nominee == identity.pub -> {:error, :nominee_is_root}
        identity.pub in profile.witnesses -> {:error, :witness_is_root}
        profile.nominee in profile.witnesses -> {:error, :witness_is_nominee}
        true -> {:ok, profile}
      end
    end
  end

  defp pin_profile(_identity, _params), do: {:error, :invalid_continuation_profile}

  @doc """
  Author the one-time catalog bootstrap command, citing the pin in its causal context and the
  root's original full-role genesis delegation as its capability.
  """
  @spec author_catalog_bootstrap(Identity.t(), Log.t(), map()) :: {:ok, Op.t()} | {:error, atom()}
  def author_catalog_bootstrap(identity, %Log{} = log, record) do
    with :ok <- bounded_space(log),
         :ok <- root_binding(identity, log),
         {:ok, observed} <- bootstrap_profile(log),
         {:ok, record} <- bootstrap_record(record),
         :ok <- bootstrap_binding(identity, log, observed, record),
         :ok <- bootstrap_key_separation(identity, record),
         :ok <- no_bootstrap(log) do
      honored_bootstrap(identity, log, record)
    end
  end

  @doc """
  Review step for one `replace_catalog_v1` attempt (plan 316 PR 2); signs nothing.

  Freezes the frontier and derives the claim from the judged history: the honored bootstrap,
  the current `:admin` holder and its acquisition capability, the beacon epoch basis, the
  inventory and the recovery cutoffs. Returns the exact possession bytes to sign and a
  caller-owned journal entry keyed by the claim nonce. See `Treehouse.CatalogReplacementAuthoring`.
  """
  @spec prepare_replace_catalog(Log.t(), map(), map()) :: {:ok, map()} | {:error, atom()}
  def prepare_replace_catalog(log, request, journal),
    do: Treehouse.CatalogReplacementAuthoring.prepare(log, request, journal)

  @doc """
  Sign one prepared `replace_catalog_v1` attempt last, after re-reading `log_source`, refusing a
  reclassified frozen state or a moved claim, and verifying both possession signatures. The frame
  is withheld when the re-read after the signing call shows reclassification.
  """
  @spec author_replace_catalog(Identity.t() | map(), Log.t() | (-> Log.t()), map(), map()) ::
          {:ok, map()} | {:error, atom(), map()}
  def author_replace_catalog(signer, log_source, attempt, possession),
    do: Treehouse.CatalogReplacementAuthoring.author(signer, log_source, attempt, possession)

  # Try each root genesis capability, in canonical order, and return the first authored op the
  # judge honors; an op that would quarantine (revoked, expired, not granted) is never returned.
  defp honored_bootstrap(identity, log, record) do
    deps = Enum.sort(Log.frontier(log))
    caps = root_capabilities(log, identity)

    with {:ok, fitting} <- bootstrap_envelope(identity, log.replica, deps, record, caps) do
      Enum.find_value(
        fitting,
        {:error, :bootstrap_not_honored},
        &honored_bootstrap(identity, log, deps, record, &1)
      )
    end
  end

  # Lifecycle contract §2 (row 318): the signature slot is fixed at 64 bytes, so a zero-signed
  # placeholder measures the signed push envelope byte-exactly before any signature is made. A
  # retained genesis may carry a malformed capability id of any length, so each candidate cap is
  # measured; one that does not fit is skipped, and only when none fits is the bootstrap refused.
  defp bootstrap_envelope(_identity, _replica, _deps, _record, []), do: {:ok, []}

  defp bootstrap_envelope(identity, replica, deps, record, caps) do
    statuses = for cap <- caps, do: {cap, bootstrap_status(identity, replica, deps, record, cap)}

    case for({cap, :ok} <- statuses, do: cap) do
      [] ->
        case Enum.find(statuses, fn {_, status} -> status != {:error, :capacity_stop} end) do
          nil -> {:error, :catalog_command_too_large}
          {_, error} -> error
        end

      fitting ->
        {:ok, fitting}
    end
  end

  defp bootstrap_status(identity, replica, deps, record, cap) do
    op = %Op{
      id: "",
      replica: replica,
      author: identity.pub,
      deps: deps,
      kind: :command,
      body: {:catalog_bootstrap_v1, [record]},
      cap: cap,
      sig: <<0::512>>
    }

    Treehouse.MemberContinuityAuthoring.envelope_status(%{op | id: Op.recompute_id(op)})
  end

  defp honored_bootstrap(identity, log, deps, record, cap) do
    with {:ok, op} <-
           Op.authored(identity, log.replica, deps, :command, {:catalog_bootstrap_v1, [record]},
             cap: cap
           ),
         false <-
           MapSet.member?(Authority.analyze(__MODULE__, Log.append!(log, op)).quarantine, op.id) do
      {:ok, op}
    else
      _ -> nil
    end
  end

  defp bootstrap_profile(log) do
    case Authority.continuation_profile(log) do
      {:ok, observed} -> {:ok, observed}
      {:error, :invalid_verified_history} -> {:error, :invalid_verified_history}
      _ -> {:error, :continuation_not_configured}
    end
  end

  # The ceremony's key-separation rule: the catalog and service keys are never the Space root's.
  defp bootstrap_key_separation(identity, record) do
    if record.catalog_key == identity.pub or record.service_key == identity.pub,
      do: {:error, :binding_key_reuse},
      else: :ok
  end

  defp bootstrap_record(record) do
    case TransportCatalog.normalize_bootstrap(record) do
      {:ok, normal} -> {:ok, normal}
      _ -> {:error, :invalid_catalog_bootstrap}
    end
  end

  defp bootstrap_binding(identity, log, observed, record) do
    if record.space == log.replica and record.space_root == identity.pub and
         observed.profile.kind == :space and observed.profile_genesis == record.profile_genesis and
         observed.profile_id == record.profile_id,
       do: :ok,
       else: {:error, :binding_mismatch}
  end

  defp no_bootstrap(log) do
    case CatalogBootstrap.observe(log) do
      {:ok, %{bootstraps: []}} -> :ok
      _ -> {:error, :catalog_bootstrap_exists}
    end
  end

  # Candidates only: root-authored genesis delegations. The ops/roles test is advisory: a
  # delegation lacking the bootstrap op or the admin role is one the judge refuses anyway
  # (`:operation_not_granted`, `:role_not_granted`), so skipping it changes no result and spares
  # a trial per decoy. Whether a candidate is honored is the judge's verdict in
  # `honored_bootstrap/3`.
  defp root_capabilities(log, identity) do
    for(
      %Op{
        kind: :authority,
        author: author,
        body: {:genesis, %Delegation{id: cap, ops: ops, roles: roles}, _}
      } <- Log.topo_ops(log),
      author == identity.pub and :catalog_bootstrap_v1 in ops and :admin in roles,
      do: cap
    )
    |> Enum.uniq()
  end

  # Legacy creation only, and intentionally local: the judge's verified-history check
  # (`Authority.continuation_pins/1`) refuses the legacy family, so legacy keeps this
  # signature-and-deps check. The bounded path never uses it.
  defp valid_retained_log?(%Log{ops: ops, replica: replica}) when is_map(ops) do
    Enum.all?(ops, fn
      {id, %Op{id: id, replica: ^replica, deps: deps} = op} ->
        Op.valid?(op) and Enum.all?(deps, &Map.has_key?(ops, &1))

      _ ->
        false
    end)
  rescue
    _ -> false
  end

  defp valid_retained_log?(_), do: false

  @doc "Observe durable root/name initialization without inferring a missing policy or name."
  @spec initialization(Log.t()) :: :uninitialized | :incomplete | :ready
  def initialization(%Log{} = log) do
    analysis = Authority.analyze(__MODULE__, log)
    honored = Enum.reject(Log.topo_ops(log), &MapSet.member?(analysis.quarantine, &1.id))

    roots =
      for %Op{kind: :authority, body: {:genesis, %Delegation{}, _}, id: id} <- honored, do: id

    ready? =
      Enum.any?(honored, fn
        %Op{kind: :command, body: {:create_space, [_]}, deps: deps} ->
          match?([_], Op.normalize_deps(deps)) and hd(Op.normalize_deps(deps)) in roots

        _ ->
          false
      end)

    cond do
      ready? -> :ready
      roots == [] -> :uninitialized
      true -> :incomplete
    end
  end

  # Intentionally local and conservative: any other genesis (honored or not, except a pin the
  # judge recognizes) and any other `create_space` on this genesis competes. This is a creation
  # refusal, not an authority verdict; `initialization/1` reads the judged history.
  defp different_initialization?(log, genesis, name_op, exempt \\ MapSet.new()) do
    Enum.any?(Log.ops(log), fn
      {id, %Op{kind: :authority, body: {:genesis, _, _}}} ->
        id != genesis.id and not MapSet.member?(exempt, id)

      {id, %Op{kind: :command, body: {:create_space, [_]}, deps: deps}} ->
        Op.normalize_deps(deps) == [genesis.id] and id != name_op.id

      _ ->
        false
    end)
  end

  # The authoring helpers below return a bare op, so like this module's other argument checks
  # (`text!/1`, `transfer_role/5`) they refuse by raising: an atom name outside the closed wire
  # vocabulary would make every peer refuse the signed frame.
  defp authored!(identity, replica, deps, kind, body) do
    case Op.authored(identity, replica, deps, kind, body) do
      {:ok, op} ->
        op

      {:error, reason}
      when reason in [:unknown_atom, :unportable_integer, :unportable_delegation, :op_too_large] ->
        raise ArgumentError,
              "operation is over the relay's size limit, names an atom outside the wire vocabulary, " <>
                "or holds an unportable integer or delegation"
    end
  end

  @doc "Author one ordinary moderator transfer; the authority judge decides its validity."
  @spec change_moderator(Identity.t(), Log.t(), Identity.pubkey(), Delegation.t()) ::
          {Op.t(), Delegation.t()}
  def change_moderator(identity, log, recipient, parent),
    do: transfer_role(identity, log, recipient, parent, :moderator)

  @doc "Author one ordinary admin transfer with the parent capability's existing bounds."
  @spec transfer_admin(Identity.t(), Log.t(), Identity.pubkey(), Delegation.t()) ::
          {Op.t(), Delegation.t()}
  def transfer_admin(identity, log, recipient, parent),
    do: transfer_role(identity, log, recipient, parent, :admin)

  defp transfer_role(identity, log, recipient, parent, role) do
    if not (is_binary(recipient) and byte_size(recipient) == 32),
      do: raise(ArgumentError, "recipient must be a public key")

    delegation =
      Delegation.new(identity, log.replica, recipient,
        parent_id: parent.id,
        ops: MapSet.to_list(parent.ops),
        roles: [role],
        expires_epoch: parent.expires_epoch
      )

    {authored!(
       identity,
       log.replica,
       Log.frontier(log),
       :authority,
       {:transfer, role, delegation, 0}
     ), delegation}
  end

  @doc "Author the existing issuer-checked grant revocation operation."
  @spec revoke_grant(Identity.t(), Log.t(), String.t()) :: Op.t()
  def revoke_grant(identity, log, delegation_id),
    do:
      authored!(
        identity,
        log.replica,
        Log.frontier(log),
        :authority,
        {:revoke, text!(delegation_id)}
      )

  @doc "Author existing witnessed role evidence; bounded continuation remains the R04/R14 gate."
  @spec witnessed_succession(Identity.t(), Log.t(), atom(), Delegation.t(), map()) :: Op.t()
  def witnessed_succession(identity, log, role, delegation, certificate)
      when role in [:admin, :moderator],
      do:
        authored!(
          identity,
          log.replica,
          Log.frontier(log),
          :authority,
          {:succeed, role, delegation, {:witnessed, certificate}}
        )

  defp admission(invitation_id, recipient, level, acceptance) do
    Enum.each([invitation_id, recipient, level, acceptance], &text!/1)

    [
      {:members, {:add, recipient}},
      {:membership_events,
       {:append,
        %{
          "action" => "admit",
          "invitation" => invitation_id,
          "level" => level,
          "recipient" => recipient
        }}},
      {:admin_actions, {:write, "admit_member"}}
    ]
  end

  defp text!(value) when is_binary(value) do
    if String.valid?(value), do: value, else: raise(ArgumentError, "Treehouse text must be UTF-8")
  end

  defp text!(_), do: raise(ArgumentError, "Treehouse value must be text")

  defp texts!(values) when is_list(values), do: Enum.map(values, &text!/1)
  defp texts!(_), do: raise(ArgumentError, "Thread scope must be a text list")

  defp reference!(value) do
    if text!(value) == "", do: raise(ArgumentError, "Thread reference is empty"), else: value
  end

  defp recipient!(value) do
    if Invitation.recipient?(value),
      do: value,
      else: raise(ArgumentError, "recipient is not a canonical public key")
  end

  @doc false
  # What an invitation or admission asks of its whole causal past, kept up to date by the
  # judge: the honored Thread references and the honored invitation revocations.
  @spec causal_index() :: map()
  def causal_index, do: %{threads: MapSet.new(), revoked: MapSet.new()}

  @doc false
  @spec causal_index(map(), Op.id(), atom(), %{Op.id() => Op.t()}) :: map()
  def causal_index(index, id, :honored, visible_ops) do
    case visible_ops[id] do
      %Op{kind: :command, body: {:create_thread, [replica, _]}} ->
        %{index | threads: MapSet.put(index.threads, replica)}

      %Op{kind: :command, body: {:revoke_invitation, [invitation]}} ->
        %{index | revoked: MapSet.put(index.revoked, invitation)}

      _ ->
        index
    end
  end

  def causal_index(index, _id, _refused, _visible_ops), do: index

  def command_conflicts(ops, verdicts, ancestors),
    do: Treehouse.MemberContinuity.command_conflicts(ops, verdicts, ancestors)

  def command_op_status(%Op{body: {:attest_member_key_v1, _}} = op, visible, context),
    do: Treehouse.MemberContinuity.command_op_status(op, visible, context)

  def command_op_status(%Op{body: {:catalog_bootstrap_v1, [record]}} = op, _visible, context) do
    with {:ok, record} <- TransportCatalog.normalize_bootstrap(record),
         {:ok, observed} <-
           Authority.continuation_profile(Log.from_ops(op.replica, context.visible_ops)),
         true <-
           record.space == op.replica and record.space_root == op.author and
             observed.root == op.author and observed.profile_genesis == record.profile_genesis and
             observed.profile_id == record.profile_id and observed.profile.kind == :space do
      :ok
    else
      _ -> {:error, :application_invalid_catalog}
    end
  end

  # Stage A only (plan 316 §3): closed shape, the honored causal bootstrap, the literal
  # claim-to-op bindings and both possession signatures. Profile, lease, epoch and the binding
  # graph are the resolver's stage B; this never calls the resolver.
  def command_op_status(
        %Op{body: {:replace_catalog_v1, [claim, catalog_possession, service_possession]}} = op,
        visible,
        context
      ) do
    with {:ok, claim} <- TransportCatalog.normalize_replacement_claim(claim),
         true <- claim.space == op.replica,
         true <- honored_bootstrap?(claim.bootstrap, op.replica, visible, context),
         true <-
           claim.author == op.author and claim.cap == op.cap and
             claim.deps == Enum.sort(Enum.uniq(op.deps)),
         true <- MapSet.member?(visible, claim.holder_epoch),
         :ok <-
           TransportCatalog.verify_replacement_possession(
             claim,
             catalog_possession,
             service_possession
           ) do
      :ok
    else
      _ -> {:error, :application_invalid_catalog}
    end
  end

  def command_op_status(%Op{body: {:issue_invitation, [recipient, threads]}}, _visible, context) do
    if Invitation.recipient?(recipient) and threads == thread_scope(context),
      do: :ok,
      else: {:error, :application_invalid_invitation}
  end

  def command_op_status(
        %Op{replica: replica, body: {:revoke_invitation, [id]}},
        visible,
        context
      ),
      do: invitation_target(id, replica, visible, context)

  def command_op_status(
        %Op{replica: replica, body: {:admit_member, [id, recipient, level, signature]}},
        visible,
        context
      ) do
    with :ok <- invitation_target(id, replica, visible, context),
         %Op{body: {:issue_invitation, [^recipient, threads]}} = invite <- context.visible_ops[id],
         true <- level in ["member", "moderator"],
         true <- threads == thread_scope(context),
         false <- revoked?(id, context),
         true <- Invitation.valid_acceptance?(replica, invite, signature) do
      :ok
    else
      {:error, reason} -> {:error, reason}
      _ -> {:error, :application_invalid_invitation}
    end
  end

  def command_op_status(_op, _visible, _context), do: :ok

  defp invitation_target(id, replica, visible, context) do
    cond do
      not MapSet.member?(visible, id) ->
        {:error, :application_target_not_visible}

      Map.get(context.verdicts, id) != :honored ->
        {:error, :application_target_quarantined}

      not match?(
        %Op{replica: ^replica, kind: :command, body: {:issue_invitation, [_, _]}},
        context.visible_ops[id]
      ) ->
        {:error, :application_wrong_target}

      true ->
        :ok
    end
  end

  defp honored_bootstrap?(id, replica, visible, context) do
    MapSet.member?(visible, id) and Map.get(context.verdicts, id) == :honored and
      match?(
        %Op{replica: ^replica, kind: :command, body: {:catalog_bootstrap_v1, [_]}},
        context.visible_ops[id]
      )
  end

  # A context built without the index is scanned instead, here and in `revoked?/2`.
  defp thread_scope(%{causal_index: index}), do: Enum.sort(index.threads)

  defp thread_scope(context) do
    for(
      {id, %Op{kind: :command, body: {:create_thread, [replica, _]}}} <- context.visible_ops,
      context.verdicts[id] == :honored,
      do: replica
    )
    |> Enum.uniq()
    |> Enum.sort()
  end

  defp revoked?(invitation_id, %{causal_index: index}),
    do: MapSet.member?(index.revoked, invitation_id)

  defp revoked?(invitation_id, context) do
    Enum.any?(context.visible_ops, fn
      {id, %Op{kind: :command, body: {:revoke_invitation, [^invitation_id]}}} ->
        context.verdicts[id] == :honored

      _ ->
        false
    end)
  end
end
