SCRIPTS := $(addprefix typescript-,types lint test example-service test-window)
.PHONY: check consistency ci rust typescript typescript-build $(SCRIPTS) adoption adoption-rust adoption-typescript phone dist format

# Everything that has to hold before a change is done, side by side.
check:
	$(MAKE) -j9 consistency ci rust typescript adoption

# Every rule has a case, versions agree, and links lead somewhere.
consistency:
	node scripts/consistency.mjs

# The scripts inside the shared workflows do what standard/ci.md says, and what README.md shows works with them.
# The cases run in folders outside of this one, where the shims of mise find no tool.
ci:
	mise exec -- node scripts/ci.mjs

rust:
	cd rust && cargo fmt --check
	cd rust && cargo clippy --locked --all-targets -- -D warnings
	cd rust && cargo clippy --locked --no-default-features -- -D warnings
	cd rust && cargo test --locked
	cd rust && RUSTDOCFLAGS="-D warnings" cargo doc --locked --no-deps
	cd rust && cargo run --locked --quiet --example daemon

typescript: $(SCRIPTS)

typescript-build:
	cd typescript && pnpm install --frozen-lockfile
	cd typescript && pnpm build

# One script of the package each. They only read what the build wrote.
$(SCRIPTS): typescript-%: typescript-build
	cd typescript && pnpm $*

# A new app can use what is shipped, and its lint finds a way around a boundary.
adoption: adoption-rust adoption-typescript
adoption-typescript: typescript-build
adoption-rust adoption-typescript: adoption-%:
	sh scripts/adoption.sh $*

# The phone example in Expo Go on an iOS simulator. It needs Xcode, so it runs before a release and after a change in what a phone uses.
phone: typescript-build
	cd typescript && pnpm test-phone

# The files of a release, for the version in VERSION.
dist:
	TAG=v$(VERSION) node scripts/consistency.mjs
	cd typescript && pnpm install --frozen-lockfile
	mkdir -p dist
	cd typescript && pnpm pack --pack-destination ../dist

format:
	cd rust && cargo fmt
	cd typescript && pnpm format
