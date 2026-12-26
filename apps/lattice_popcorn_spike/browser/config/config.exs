import Config

# The realm signs with Ed25519, so the bundle always needs the crypto runtime.
config :popcorn, runtime_variant: :crypto
