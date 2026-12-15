import SwiftUI

/// The draft lives in memory while onboarding can be replayed. External
/// delivery is always an explicit choice in the system share sheet.
struct TaskDraft: View {
    @Binding var text: String
    @FocusState.Binding var editing: Bool
    let buttonHeight: CGFloat
    @State private var copied = false
    @Environment(\.dynamicTypeSize) private var typeSize
    private var message: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(spacing: 10) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Give Vela a task")
                        .font(.largeTitle.bold()).tracking(-1.08)
                        .accessibilityAddTraits(.isHeader)
                    Text("Draft a message to share in a group that uses Vela.")
                        .font(.body).foregroundStyle(Palette.ink.opacity(0.76))
                        .padding(.top, 8).padding(.bottom, 17)
                    VStack(alignment: .trailing, spacing: 4) {
                        TextField(
                            "What would you like done?", text: $text,
                            prompt: Text("What would you like done?").foregroundStyle(Palette.ink.opacity(0.62)),
                            axis: .vertical
                        )
                        .lineLimit(3...8).focused($editing)
                        .accessibilityIdentifier("draft")
                        if !text.isEmpty {
                            HStack {
                                ShareLink(item: message) {
                                    Label("Share task", systemImage: "square.and.arrow.up")
                                }
                                .accessibilityIdentifier("share")
                                .disabled(message.isEmpty)
                                Spacer()
                                Button("Clear") {
                                    editing = false
                                    text = ""
                                }
                            }
                            .font(.subheadline.weight(.medium))
                            .frame(minHeight: 40)
                        }
                    }
                    .padding(16)
                    .frame(minHeight: 114, alignment: .top)
                    .background(.white.opacity(0.74), in: RoundedRectangle(cornerRadius: 19))
                    .overlay(
                        RoundedRectangle(cornerRadius: 19)
                            .stroke(Palette.primary.opacity(editing ? 0.68 : 0.16), lineWidth: 1))
                    if text.isEmpty {
                        let layout =
                            typeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 8))
                        layout {
                            suggestion(
                                "Catch me up", "Summarize today’s discussion and flag anything that needs my input."
                            )
                            suggestion(
                                "Find action items",
                                "List the action items from this discussion, with owners and due dates where mentioned."
                            )
                        }.padding(.top, 12)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 1)
            }
            .scrollDismissesKeyboard(.interactively).scrollIndicators(.hidden)
            Button {
                UIPasteboard.general.string = message
                editing = false
                copied = true
            } label: {
                Label(copied ? "Copied" : "Copy task", systemImage: copied ? "checkmark" : "doc.on.doc")
            }
            .disabled(message.isEmpty)
            .accessibilityIdentifier("copy")
            .buttonStyle(PrimaryAction(height: buttonHeight))
            .sensoryFeedback(.success, trigger: copied) { _, new in new }
            .onChange(of: text) { _, _ in copied = false }
            .task(id: copied) {
                if copied {
                    do {
                        try await Task.sleep(for: .seconds(1.8))
                        copied = false
                    } catch {
                        // Editing or leaving the screen cancels the confirmation.
                        assert(error is CancellationError)
                    }
                }
            }
        }
        .tint(Palette.primary)
    }

    private func suggestion(_ name: String, _ value: String) -> some View {
        Button {
            text = value
            editing = true
        } label: {
            Text(name).font(.subheadline.weight(.medium))
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(Palette.primary.opacity(0.07), in: Capsule())
        }.buttonStyle(.plain)
    }

}
