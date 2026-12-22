defmodule TownshipWeb.MixProject do
  use Mix.Project

  def project do
    [
      app: :township_web,
      version: "0.1.0",
      build_path: "../../_build",
      config_path: "../../config/config.exs",
      deps_path: "../../deps",
      lockfile: "../../mix.lock",
      elixir: "~> 1.19",
      elixirc_paths: elixirc_paths(Mix.env()),
      start_permanent: Mix.env() == :prod,
      deps: deps(),
      aliases: aliases()
    ]
  end

  # Run "mix help compile.app" to learn about applications.
  def application do
    [
      extra_applications: [:logger, :runtime_tools],
      mod: {TownshipWeb.Application, []}
    ]
  end

  # Run "mix help deps" to learn about dependencies.
  defp deps do
    [
      {:lattice_core, in_umbrella: true},
      {:lattice_web_socket, in_umbrella: true},
      {:bandit, "~> 1.15"},
      {:esbuild, "~> 0.10", runtime: Mix.env() == :dev},
      {:jason, "~> 1.4"},
      {:lazy_html, "~> 0.1.16", only: :test},
      {:phoenix, "~> 1.8.17"},
      {:phoenix_html, "~> 4.4"},
      {:phoenix_live_view, "~> 1.1.35"},
      {:plug, ">= 1.20.4 and < 2.0.0"},
      {:plug_crypto, ">= 2.2.1 and < 3.0.0"},
      {:sobelow, "~> 0.14", only: [:dev, :test], runtime: false}
    ]
  end

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_env), do: ["lib"]

  defp aliases do
    [
      setup: ["deps.get", "esbuild.install --if-missing", "assets.build"],
      "assets.build": ["esbuild township_web"]
    ]
  end
end
