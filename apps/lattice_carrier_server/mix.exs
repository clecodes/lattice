defmodule LatticeCarrierServer.MixProject do
  use Mix.Project

  def project do
    [
      app: :lattice_carrier_server,
      version: "0.1.0",
      build_path: "../../_build",
      config_path: "../../config/config.exs",
      deps_path: "../../deps",
      lockfile: "../../mix.lock",
      elixir: "~> 1.19",
      elixirc_paths: elixirc_paths(Mix.env()),
      start_permanent: Mix.env() == :prod,
      deps: deps()
    ]
  end

  # The lattice_carrier_pilot release is declared in the umbrella root's
  # mix.exs (Mix umbrella releases must live at the root to be visible to
  # `mix release` run there), not here.

  def application do
    [
      extra_applications: [:logger, :crypto, :cowboy, :jason],
      mod: {LatticeCarrierServer.Application, []}
    ]
  end

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_), do: ["lib"]

  defp deps do
    [
      {:lattice_core, in_umbrella: true},
      {:lattice_web_socket, in_umbrella: true},
      {:township_web, in_umbrella: true, only: :test, runtime: false},
      {:cowboy, "~> 2.22"},
      {:cowlib, "~> 2.23"},
      {:jason, "~> 1.4"}
    ]
  end
end
