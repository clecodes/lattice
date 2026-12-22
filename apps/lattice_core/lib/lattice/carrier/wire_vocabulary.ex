defmodule Lattice.Carrier.WireVocabulary do
  @moduledoc """
  The closed vocabulary of atom names a carrier op may carry (plan 190, ruling D2).

  Op admission on the wire depends only on the frame bytes and this list: a name outside it
  refuses the frame, so two nodes can never disagree about a frame because one happens to hold
  an atom the other lacks. Op decoding creates atoms only for listed names, which bounds the
  atom table.

  The list covers the op kinds; the authority, inbox and tombstone body tags; every command,
  field and role name declared by a `use Lattice.Replica` module; the closed cutoff vocabulary
  of `Treehouse.CatalogCutoff` (catalog evidence round-trips through the wire); and the names
  the committed conformance frames use. `mix lattice.export_vectors` writes the same list to
  `clients/lattice-client/src/wire_vocabulary.ts`, and
  `test/lattice2/wire_vocabulary_test.exs` fails until a new declaration is listed here.

  `reasons/0` is the separate, explicit set of reasons a wire report can carry: the
  `Lattice.Log.accept/2` outcomes that `Lattice.Sync.deliver/2` puts in a report. Authority
  verdicts such as `:invalid_transfer` are op-level quarantine reasons and stay out of it.
  """

  @names [
    "__beacon__",
    "__continuation__",
    "abort_election",
    "accept",
    "active",
    "admin",
    "admin_actions",
    "admission",
    "admit",
    "admit_member",
    "archive_thread",
    "archived",
    "attest_close",
    "attest_member_key_v1",
    "audience",
    "author",
    "author_edit",
    "author_tombstone",
    "authority",
    "bad_signature",
    "beacon",
    "binding",
    "bootstrap",
    "bounded_continuation",
    "bounded_space_admin_v1",
    "bulletin",
    "bytes",
    "cap",
    "catalog",
    "catalog_bootstrap_v1",
    "catalog_key",
    "certify_close",
    "claim",
    "clerk",
    "clerk_locked?",
    "close_clerk",
    "close_matter",
    "close_mayor",
    "command",
    "condition_notes",
    "configure_election",
    "consent",
    "continuation_v1",
    "create_space",
    "create_thread",
    "creation",
    "custody",
    "custody_transfer",
    "cutoffs",
    "delegation_id",
    "delete_message",
    "delist_tool",
    "delivered",
    "deny",
    "deps",
    "describe",
    "description",
    "dormant_ticks",
    "drop_neighbor",
    "enrollment",
    "entries",
    "epoch",
    "epoch_basis",
    "events",
    "expires_epoch",
    "extra",
    "frontier",
    "generation",
    "genesis",
    "get",
    "ghost",
    "grant",
    "heartbeat",
    "holder",
    "holder_epoch",
    "id",
    "inbox",
    "inventory",
    "inventory_digest",
    "invitations",
    "issue_invitation",
    "issuer",
    "join",
    "kind",
    "leave",
    "link_election",
    "list_tool",
    "live",
    "lock",
    "locked?",
    "log_digest",
    "malformed",
    "manage",
    "max_epoch_step",
    "max_lease_epochs",
    "mayor",
    "mayor_locked?",
    "member",
    "members",
    "membership_events",
    "message",
    "messages",
    "mode",
    "moderation",
    "moderator",
    "moderator_actions",
    "moderator_tombstone",
    "name",
    "neighbors",
    "nested",
    "new_catalog_key",
    "new_origin",
    "new_pub",
    "new_service_id",
    "new_service_key",
    "new_signature",
    "nominee",
    "nonce",
    "not_granted",
    "note_condition",
    "notes",
    "old_admission",
    "old_membership",
    "old_pub",
    "old_signature",
    "open_election",
    "ops",
    "origin",
    "parent",
    "parent_id",
    "parents",
    "participants",
    "policy_id",
    "post",
    "post_bulletin",
    "posts",
    "previous",
    "prior_catalog",
    "prior_catalogs",
    "product",
    "profile_genesis",
    "profile_id",
    "propose_close",
    "publish_box_seal",
    "publish_protocol_artifact",
    "publish_roster",
    "publish_setup",
    "publish_tally",
    "reason",
    "recovery",
    "reference",
    "reject",
    "remove_member",
    "removed",
    "reopen_matter",
    "replace_catalog_v1",
    "replacement_rule",
    "replica",
    "request",
    "response",
    "revision",
    "revoke",
    "revoke_invitation",
    "revoked_invitations",
    "role",
    "roles",
    "root",
    "rotation",
    "route",
    "schema",
    "seize_records",
    "service",
    "service_id",
    "service_key",
    "set_name",
    "set_summary",
    "set_title",
    "sig",
    "signature",
    "signatures",
    "source",
    "space",
    "space_root",
    "state",
    "steward",
    "submit_ballot",
    "succeed",
    "successor",
    "summary",
    "thread",
    "threads",
    "threshold",
    "title",
    "tombstone",
    "transfer",
    "treehouse",
    "treehouse_space_v1",
    "treehouse_thread_v1",
    "undeclared",
    "unlock",
    "version",
    "vouch_in",
    "vouchers",
    "witness",
    "witnessed",
    "witnesses"
  ]

  @name_set MapSet.new(@names)

  # The atoms themselves, held in this module's literals: loading the module interns every
  # listed name, so a VM that restores a log can read any op a relay was able to admit.
  @atoms Enum.map(@names, &String.to_atom/1)

  @reasons [:already_quarantined, :bad_signature, :wrong_replica]

  @doc "Every atom name a carrier op may carry, sorted."
  @spec names() :: [String.t()]
  def names, do: @names

  @doc """
  Every listed name as an atom. A caller that reads a stored log with atom creation off
  (`Lattice.Log.restore/1`) calls this first: the wire decoder creates an atom for any listed
  name, and no other module is guaranteed to hold all of them.
  """
  @spec atoms() :: [atom()]
  def atoms, do: @atoms

  @doc "Whether `name` is on the closed vocabulary."
  @spec known?(term()) :: boolean()
  def known?(name) when is_binary(name), do: MapSet.member?(@name_set, name)
  def known?(_name), do: false

  @doc "Every reason a carrier report may carry."
  @spec reasons() :: [atom()]
  def reasons, do: @reasons
end
