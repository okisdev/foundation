SCRIPTS := $(addprefix typescript-,types lint test example-service test-window)
# What only a Mac can build. A check on Linux leaves it to the one on macOS.
ifeq ($(shell uname),Darwin)
MAC := swift adoption-swift
endif
.PHONY: check consistency ci rust links typescript typescript-build $(SCRIPTS) swift swift-phone adoption adoption-rust adoption-typescript adoption-swift phone dist format

# Everything that has to hold before a change is done, side by side.
check:
	$(MAKE) -j9 consistency ci rust typescript links adoption $(MAC)

# Every rule has a case, versions agree, and links lead somewhere.
consistency:
	node scripts/consistency.mjs

# The scripts inside the shared workflows do what standard/ci.md says, and what README.md shows works with them.
# The cases run in folders outside of this one, where the shims of mise find no tool.
ci:
	mise exec -- node scripts/ci.mjs

rust:
	cd rust && cargo fmt --check
	cd rust && cargo clippy --locked --all-targets --all-features -- -D warnings
	cd rust && cargo clippy --locked --all-targets -- -D warnings
	cd rust && cargo clippy --locked --no-default-features -- -D warnings
	cd rust && cargo test --locked --all-features
	cd rust && RUSTDOCFLAGS="-D warnings" cargo doc --locked --all-features --no-deps
	cd rust && cargo run --locked --quiet --example daemon

# Programs of every language that this machine builds talk to each other.
links: rust typescript-build $(filter swift,$(MAC))
	node scripts/links.mjs

typescript: $(SCRIPTS)

typescript-build:
	cd typescript && pnpm install --frozen-lockfile
	cd typescript && pnpm build

# One script of the package each. They only read what the build wrote.
$(SCRIPTS): typescript-%: typescript-build
	cd typescript && pnpm $*

# The cases run on the Mac. iOS and watchOS have parts of their own, which only a build for them compiles.
swift:
	xcrun swift format lint --strict --configuration swift/.swift-format -r swift Package.swift
	mise exec -- swiftlint lint --quiet --strict --config swift/swiftlint.yml swift
	xcrun swift test
	xcrun swift run Folders
	xcodebuild -quiet -scheme Boundary -destination generic/platform=iOS build
	xcodebuild -quiet -scheme Boundary -destination generic/platform=watchOS build

# The same cases on an iOS simulator, the one that runs already or the first iPhone there is. It is not quiet, because that hides why a test failed.
swift-phone:
	id=$$(xcrun simctl list devices available | grep -E 'iPhone.*\(' | sort -t '(' -k 3,3 | grep -oE '[0-9A-F]{8}-[0-9A-F-]{27}' | head -1) && \
		xcrun simctl bootstatus "$$id" -b && \
		xcodebuild -scheme foundation-Package -destination "id=$$id" test

# A new app can use what is shipped, and its lint finds a way around a boundary.
adoption: adoption-rust adoption-typescript
adoption-typescript: typescript-build
adoption-rust adoption-typescript adoption-swift: adoption-%:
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
	xcrun swift format format --configuration swift/.swift-format -i -r swift Package.swift
	cd typescript && pnpm format
