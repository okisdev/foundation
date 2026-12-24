SCRIPTS := $(addprefix typescript-,types lint test example-service test-window)
.PHONY: check consistency ci rust typescript $(SCRIPTS) adoption phone dist format

# Everything that has to hold before a change is done.
check:
	$(MAKE) -j4 consistency ci rust typescript
	$(MAKE) adoption

# Every rule has a case, versions agree, and links lead somewhere.
consistency:
	node scripts/consistency.mjs

# The scripts inside the shared workflows do what standard/ci.md says, and what README.md shows works with them.
ci:
	node scripts/ci.mjs

rust:
	cd rust && cargo fmt --check
	cd rust && cargo clippy --locked --all-targets -- -D warnings
	cd rust && cargo clippy --locked --no-default-features -- -D warnings
	cd rust && cargo test --locked
	cd rust && RUSTDOCFLAGS="-D warnings" cargo doc --locked --no-deps
	cd rust && cargo run --locked --quiet --example daemon

typescript:
	cd typescript && pnpm install --frozen-lockfile
	cd typescript && pnpm build
	$(MAKE) -j5 $(SCRIPTS)

# One script of the package each. They only read what the build wrote.
$(SCRIPTS): typescript-%:
	cd typescript && pnpm $*

# A new app can use what is shipped, and its lint finds a way around a boundary.
adoption:
	sh scripts/adoption.sh

# The phone example in Expo Go on an iOS simulator. It needs Xcode, so it runs before a release and after a change in what a phone uses.
phone:
	cd typescript && pnpm install --frozen-lockfile
	cd typescript && pnpm build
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
