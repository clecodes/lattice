defmodule LatticeCarrierServer.Application do
  @moduledoc false

  use Application

  alias LatticeCarrierServer.{DemoAdmission, DemoSlots, Health, PeerBounds, Runtime}

  @impl Application
  def start(_type, _args) do
    case demo_admission_refusal() do
      :ok -> start_supervisor()
      {:error, _reason} = refusal -> refusal
    end
  end

  # Demo admission (row 621) is dev-script scaffolding: it never boots inside a
  # release, beside an operator root, or without a manifest. Demo slots (row
  # 623) never boot inside a release or without admission, whose own refusals
  # then apply. The check runs before the manifest is read.
  defp demo_admission_refusal do
    slots? = Application.get_env(:lattice_carrier_server, :demo_slots) != nil
    admission? = Application.get_env(:lattice_carrier_server, :demo_admission) != nil

    cond do
      slots? and is_binary(System.get_env("RELEASE_ROOT")) -> {:error, :demo_slots_in_release}
      slots? and not admission? -> {:error, :demo_slots_without_admission}
      not admission? -> :ok
      is_binary(System.get_env("RELEASE_ROOT")) -> {:error, :demo_admission_in_release}
      operator_root_set?() -> {:error, :demo_admission_with_operator_root}
      not manifest_set?() -> {:error, :demo_admission_without_manifest}
      true -> :ok
    end
  end

  defp operator_root_set?,
    do: Application.get_env(:lattice_carrier_server, :operator_root) != nil

  defp manifest_set?, do: is_binary(Application.get_env(:lattice_carrier_server, :manifest))

  defp start_supervisor do
    manifest_path = Application.get_env(:lattice_carrier_server, :manifest)

    gate_children =
      if is_binary(manifest_path),
        do: [{LatticeCarrierServer.Operator.ReleaseGate, latch: :atomics.new(1, [])}],
        else: []

    children =
      [
        {LatticeCarrierServer.ProbeRealm.Owner, []},
        {LatticeCarrierServer.RelayBudget.Owner, []},
        PeerBounds.registry_spec(),
        {Health.StorageCache, []},
        {Registry, keys: :unique, name: LatticeCarrierServer.Registry}
      ] ++
        gate_children ++
        [{LatticeCarrierServer.RuntimeSupervisor, {manifest_path, configured_server()}}] ++
        DemoAdmission.child_specs() ++ DemoSlots.child_specs()

    case Supervisor.start_link(children,
           strategy: :rest_for_one,
           name: LatticeCarrierServer.ApplicationSupervisor
         ) do
      {:ok, _pid} = started ->
        started

      {:error, reason} ->
        Runtime.clear()
        {:error, preflight_reason(reason)}
    end
  end

  # A refused preflight now runs under the runtime supervisor; start still
  # returns the structured reason prepare gave, as it did before.
  defp preflight_reason(
         {:shutdown,
          {:failed_to_start_child, LatticeCarrierServer.RuntimeSupervisor,
           {:shutdown, {:carrier_release_preflight_refused, reason}}}}
       ),
       do: reason

  defp preflight_reason(
         {:shutdown,
          {:failed_to_start_child, DemoAdmission.Supervisor,
           {:shutdown,
            {:failed_to_start_child, DemoAdmission.Owner, {:demo_admission_refused, _} = refused}}}}
       ),
       do: refused

  defp preflight_reason(
         {:shutdown,
          {:failed_to_start_child, DemoSlots.Supervisor,
           {:shutdown,
            {:failed_to_start_child, DemoSlots.Owner, {:demo_slots_refused, _} = refused}}}}
       ),
       do: refused

  defp preflight_reason(reason), do: reason

  @impl Application
  def stop(_state), do: Runtime.clear()

  defp configured_server do
    case Application.get_env(:lattice_carrier_server, :server_options) do
      nil -> []
      opts when is_list(opts) -> [{LatticeCarrierServer, opts}]
    end
  end
end

defmodule LatticeCarrierServer.RuntimeSupervisor do
  @moduledoc false

  use Supervisor

  @spec start_link([Supervisor.child_spec() | {module(), term()}]) :: Supervisor.on_start()
  def start_link(children), do: Supervisor.start_link(__MODULE__, children, name: __MODULE__)

  @impl Supervisor
  def init({manifest_path, configured}) do
    owner = if is_binary(manifest_path), do: LatticeCarrierServer.Operator.ReleaseGate.owner()

    operator_root = Application.get_env(:lattice_carrier_server, :operator_root)

    case LatticeCarrierServer.Runtime.prepare_owned(
           manifest_path,
           owner,
           configured != [],
           operator_root
         ) do
      {:ok, children} -> Supervisor.init(configured ++ children, strategy: :one_for_one)
      {:error, reason} -> exit({:shutdown, {:carrier_release_preflight_refused, reason}})
    end
  end

  def init(children), do: Supervisor.init(children, strategy: :one_for_one)
end
