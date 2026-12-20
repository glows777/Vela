import SwiftUI
import UIKit
import VelaUI

struct Welcome: View {
    @Binding private var completed: Bool
    private let session: BridgeSessionModel
    private let isReplayOverlay: Bool
    @State private var director: PressDirector
    @State private var editing = false
    @State private var footerHeight: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase
    @ScaledMetric(relativeTo: .largeTitle) private var headline: CGFloat = 55
    @ScaledMetric(relativeTo: .body) private var detail: CGFloat = 22
    @GestureState private var touching = false

    init(
        completed: Binding<Bool>,
        session: BridgeSessionModel,
        isReplayOverlay: Bool = false
    ) {
        _completed = completed
        self.session = session
        self.isReplayOverlay = isReplayOverlay
        _director = State(initialValue: PressDirector(completed: completed.wrappedValue && !isReplayOverlay))
    }

    var body: some View {
        GeometryReader { bounds in
            let top = bounds.safeAreaInsets.top
            let bottom = bounds.safeAreaInsets.bottom
            let width = max(1, bounds.size.width)
            let height = bounds.size.height + top + bottom
            let headerY = max(4, height * 0.067 - top)
            let gap = max(12, min(30, height * 0.05 - bottom))
            let compact = typeSize.isAccessibilitySize || height < 720
            let inset = width * (typeSize.isAccessibilitySize ? 0.045 : 0.058)
            let buttonHeight = max(54, min(72, height * 0.0745))
            let editorTop =
                editing || typeSize.isAccessibilitySize ? top + headerY + 59 : height * (compact ? 0.37 : 0.395)
            ZStack(alignment: .top) {
                if director.phase != .draft {
                    tour(width: width, height: height, compact: compact, buttonHeight: buttonHeight)
                        .padding(.horizontal, inset)
                        .padding(.bottom, gap)
                        .opacity(Double(1 - smooth(0.012, 0.242, director.tear)))
                        .allowsHitTesting(director.phase == .tour)
                        .accessibilityHidden(director.phase != .tour)
                }
                if director.tear > 0.55 {
                    let show = smooth(0.568, 0.928, director.tear)
                    postTearSurface(buttonHeight: buttonHeight)
                        .padding(.horizontal, inset)
                        .padding(.top, editorTop - top)
                        .padding(.bottom, editing ? 8 : gap)
                        .opacity(Double(show))
                        .offset(y: CGFloat(1 - show) * height * 0.06)
                        .allowsHitTesting(director.phase == .draft)
                }
                header
                    .padding(.horizontal, inset)
                    .padding(.top, headerY)
                if let failure = director.error {
                    Text(failure).font(.caption).multilineTextAlignment(.center)
                        .padding(.horizontal, 24).padding(.top, headerY + 60)
                }
            }
            .frame(width: width, height: bounds.size.height, alignment: .top)
            .background {
                GeometryReader { canvas in
                    let size = canvas.size
                    let messageY =
                        footerHeight > 0 ? size.height - bottom - gap - footerHeight : size.height * 0.656
                    let viewport = PressViewport(
                        width: Float(size.width), height: Float(size.height),
                        headerBottom: Float((top + headerY + 44) / width), copyTop: Float(messageY / width),
                        editorTop: Float(editorTop / width))
                    PressView(director: director, viewport: viewport)
                        .accessibilityHidden(true)
                }
                .ignoresSafeArea()
            }
        }
        .background(Color("LaunchBackground").ignoresSafeArea())
        .foregroundStyle(Palette.ink)
        .onChange(of: scenePhase, initial: true) { _, phase in director.setActive(phase == .active) }
        .onChange(of: reduced, initial: true) { _, value in director.setPaused(value) }
        .onChange(of: director.phase) { _, phase in
            guard !isReplayOverlay else { return }
            if phase == .draft { completed = true }
            if phase == .tour { completed = false }
        }
        .alert(
            "Sound unavailable",
            isPresented: Binding(get: { director.soundFailure != nil }, set: { _ in director.soundFailure = nil })
        ) {
            Button("OK") { director.soundFailure = nil }
        } message: {
            Text(director.soundFailure ?? "")
        }
    }

    @ViewBuilder
    private func postTearSurface(buttonHeight: CGFloat) -> some View {
        if isReplayOverlay {
            VStack(spacing: 16) {
                Spacer(minLength: 8)
                VStack(alignment: .leading, spacing: 8) {
                    Text("Back to Vela")
                        .font(.title.bold())
                        .tracking(-0.6)
                    Text("Your Host Bridge credentials remain paired in iOS Keychain.")
                        .font(.body)
                        .foregroundStyle(Palette.ink.opacity(0.76))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Spacer()
                Button {
                    session.finishIntroReplay()
                } label: {
                    Text("Return to Workspace")
                }
                .buttonStyle(PrimaryAction(height: buttonHeight))
                .accessibilityIdentifier("returnToWorkspace")
            }
        } else {
            PairingView(
                session: session,
                mode: .onboarding,
                buttonHeight: buttonHeight,
                onEditingChanged: { editing = $0 }
            )
        }
    }

    private var header: some View {
        HStack(spacing: 5) {
            Wordmark().padding(.leading, 3)
            Spacer()
            if editing {
                Button("Done") {
                    editing = false
                    UIApplication.shared.sendAction(
                        #selector(UIResponder.resignFirstResponder),
                        to: nil,
                        from: nil,
                        for: nil
                    )
                }
                .font(.headline)
                .frame(minWidth: 44, minHeight: 44)
                .accessibilityIdentifier("doneEditing")
            } else {
                Button(action: director.toggleSound) {
                    Image(systemName: director.sound ? "speaker.wave.2" : "speaker.slash")
                        .frame(width: 44, height: 44).contentShape(Circle())
                }
                .accessibilityLabel(director.sound ? "Mute sounds" : "Enable mechanical sounds")
                .accessibilityIdentifier("sound")
                .sensoryFeedback(.selection, trigger: director.sound)
            }
            if isReplayOverlay {
                Button {
                    session.finishIntroReplay()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 15, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .background(Palette.ink.opacity(0.075), in: Circle())
                }
                .accessibilityLabel("Close replay")
                .accessibilityIdentifier("closeReplay")
            } else if director.phase == .draft {
                Button {
                    editing = false
                    UIApplication.shared.sendAction(
                        #selector(UIResponder.resignFirstResponder),
                        to: nil,
                        from: nil,
                        for: nil
                    )
                    director.replay()
                } label: {
                    Image(systemName: "arrow.counterclockwise").frame(width: 44, height: 44)
                        .background(Palette.ink.opacity(0.075), in: Circle())
                }
                .accessibilityLabel("Replay onboarding").accessibilityIdentifier("replay")
            } else if !reduced {
                Button {
                    director.setPaused(!director.paused)
                } label: {
                    Image(systemName: director.paused ? "play.fill" : "pause.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .frame(width: 44, height: 44)
                        .background(Palette.ink.opacity(0.075), in: Circle())
                }
                .disabled(director.phase != .tour)
                .accessibilityLabel(director.paused ? "Resume motion" : "Pause motion")
                .accessibilityIdentifier("motion")
            }
        }
        .font(.system(size: 18, weight: .medium))
        .buttonStyle(.plain)
    }

    private var interaction: some View {
        Color.clear
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($touching) { _, value, _ in value = true }
                    .onChanged { value in
                        director.gesture(start: value.startLocation, translation: value.translation)
                    }
                    .onEnded { value in director.release(velocity: value.velocity) }
            )
            .onChange(of: touching) { _, down in if !down { director.release(cancelled: true) } }
            .accessibilityElement()
            .accessibilityLabel("Illustrated paper emerging from a red printer")
            .accessibilityValue("Page \(Int(director.page.rounded())+1) of 3")
            .accessibilityIdentifier("printer")
            .accessibilityAdjustableAction { direction in
                let current = Int(director.page.rounded())
                if let page = PressPage(rawValue: current + (direction == .increment ? 1 : -1)) {
                    director.turn(to: page)
                }
            }
    }

    private func tour(width: CGFloat, height: CGFloat, compact: Bool, buttonHeight: CGFloat) -> some View {
        let active = director.currentPage
        let index = active.rawValue
        let large = typeSize.isAccessibilitySize
        return ZStack(alignment: .bottom) {
            interaction.padding(.bottom, buttonHeight + 48)
            VStack(spacing: 0) {
                ZStack(alignment: .top) {
                    ForEach(PressPage.allCases, id: \.rawValue) { page in
                        let distance = Float(page.rawValue) - director.page
                        let fontScale: CGFloat = page == .meet ? 1 : page == .topic ? 0.704 : 0.842
                        let size = min(large ? 64 : width * 0.159, headline, compact && !large ? 44 : 68)
                        VStack(spacing: compact ? 5 : width * 0.025) {
                            Text(page.title)
                                .font(.system(size: size * fontScale, weight: .bold))
                                .tracking(-size * fontScale * 0.045)
                                .lineLimit(1).minimumScaleFactor(0.48)
                                .frame(minHeight: size * 1.1)

                            Text(large ? page.body.replacingOccurrences(of: "\n", with: " ") : page.body)
                                .font(.system(size: large ? min(detail, 44) : min(detail, compact ? 19 : 26)))
                                .tracking(-0.38)
                                .foregroundStyle(Palette.ink.opacity(contrast == .increased ? 1 : 0.76))
                                .minimumScaleFactor(0.77)
                                .lineLimit(large ? 4 : 2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity, minHeight: height * 0.156, alignment: .top)
                        .opacity(Double(1 - smooth(0.183, 0.502, abs(distance))))
                        .offset(y: CGFloat(distance) * 36)

                    }
                }
                .allowsHitTesting(false)
                .accessibilityRepresentation {
                    VStack {
                        Text(active.title)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("pageTitle")
                        Text(active.body)
                    }
                }
                HStack(spacing: 0) {
                    ForEach(PressPage.allCases, id: \.rawValue) { page in
                        let t = 1 - smooth(0, 1, abs(Float(page.rawValue) - director.page))
                        Button {
                            director.turn(to: page)
                        } label: {
                            Capsule().fill(Palette.ink.opacity(0.2))
                                .overlay(Capsule().fill(Palette.signal).opacity(Double(t)))
                                .frame(width: 9 + 21 * CGFloat(t), height: 9)
                                .frame(width: 40, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(page.title)
                        .accessibilityIdentifier("page\(page.rawValue+1)")
                        .accessibilityAddTraits(page.rawValue == index ? .isSelected : [])
                    }
                }
                .frame(height: max(44, height * 0.063))
                Button(action: director.next) {
                    HStack(spacing: 12) {
                        Text(index == 2 ? "Get started" : "Continue")
                        if !large { Image(systemName: "arrow.right").fontWeight(.semibold) }
                    }
                }
                .buttonStyle(PrimaryAction(height: buttonHeight))
                .accessibilityIdentifier("enter")
            }
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) {
                $0.size.height
            } action: {
                footerHeight = $0
            }
        }
    }
}
