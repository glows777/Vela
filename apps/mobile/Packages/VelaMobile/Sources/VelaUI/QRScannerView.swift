#if os(iOS)
@preconcurrency import AVFoundation
import SwiftUI
import UIKit
import VelaProtocol

/// Native camera QR scanner sheet for `vela://pair?...` codes printed by `bun run bridge:pair`.
public struct QRScannerView: View {
    public let onScanned: (VelaPairingPayload) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var authorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var cameraError: String?
    @State private var scanBanner: String?

    public init(onScanned: @escaping (VelaPairingPayload) -> Void) {
        self.onScanned = onScanned
    }

    public var body: some View {
        let colors = VelaMonoColors.palette(for: colorScheme)
        NavigationStack {
            ZStack {
                colors.canvas.ignoresSafeArea()

                if AVCaptureDevice.default(for: .video) == nil {
                    unavailableCard(
                        title: "Camera Unavailable",
                        message: "This device does not expose a live camera. Close this sheet and tap Paste Pairing Link or enter your Bridge URL and token manually."
                    )
                } else {
                    switch authorizationStatus {
                    case .authorized:
                        liveScannerSurface
                    case .notDetermined:
                        ProgressView("Requesting camera access…")
                            .task {
                                let granted = await AVCaptureDevice.requestAccess(for: .video)
                                authorizationStatus = granted ? .authorized : .denied
                            }
                    case .denied, .restricted:
                        deniedCard
                    @unknown default:
                        deniedCard
                    }
                }
            }
            .navigationTitle("Scan Bridge QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    private var liveScannerSurface: some View {
        ZStack {
            if let cameraError {
                unavailableCard(title: "Scanner Error", message: cameraError)
            } else {
                QRCameraPreview(
                    onCode: handleRawQRCode,
                    onError: { message in cameraError = message }
                )
                .ignoresSafeArea()

                VStack {
                    Spacer()
                    RoundedRectangle(cornerRadius: 28, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.9), lineWidth: 2.5)
                        .frame(width: 248, height: 248)
                        .shadow(color: .black.opacity(0.45), radius: 14)
                    Spacer()
                    VStack(spacing: 8) {
                        if let scanBanner {
                            Text(scanBanner)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(Color.red.opacity(0.85), in: Capsule())
                        }
                        Text("Point at the QR code from `bun run bridge:pair`")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .velaGlassCapsule(interactive: false)
                    }
                    .padding(.bottom, 32)
                }
                .padding(.horizontal, 20)
            }
        }
    }

    private var deniedCard: some View {
        VStack(spacing: 16) {
            Image(systemName: "camera.fill")
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
            Text("Camera Access Required")
                .font(.title3.weight(.semibold))
            Text("Allow camera access in Settings to scan your Vela Host Bridge QR code, or paste the pairing link instead.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                Link("Open Settings", destination: settingsURL)
                    .buttonStyle(.glassProminent)
            }
        }
        .padding(28)
    }

    private func unavailableCard(title: String, message: String) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text(title)
                .font(.title3.weight(.semibold))
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Close") { dismiss() }
                .buttonStyle(.glassProminent)
        }
        .padding(28)
    }

    private func handleRawQRCode(_ raw: String) {
        do {
            let link = try VelaDeepLink.parse(raw)
            guard case .pair(let payload) = link else {
                scanBanner = "Scanned a terminal link instead of a pairing QR code."
                return
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onScanned(payload)
            dismiss()
        } catch {
            scanBanner = error.localizedDescription
        }
    }
}

private struct QRCameraPreview: UIViewControllerRepresentable {
    let onCode: @MainActor (String) -> Void
    let onError: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        let controller = QRCameraViewController()
        controller.onCode = onCode
        controller.onError = onError
        return controller
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {}
}

private final class QRCameraViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: (@MainActor (String) -> Void)?
    var onError: (@MainActor (String) -> Void)?

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "si.velab.Vela.qr-scanner")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var lastDeliveredValue: String?
    private var lastDeliveredAt: Date = .distantPast

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        self.previewLayer = preview

        configureSession()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let captureSession = session
        sessionQueue.async {
            if captureSession.isRunning {
                captureSession.stopRunning()
            }
        }
    }

    private func configureSession() {
        guard let device = AVCaptureDevice.default(for: .video) else {
            reportError("No rear camera is available on this device.")
            return
        }
        do {
            let input = try AVCaptureDeviceInput(device: device)
            guard session.canAddInput(input) else {
                reportError("Unable to attach camera input to QR capture session.")
                return
            }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else {
                reportError("Unable to attach QR metadata output.")
                return
            }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            }

            let captureSession = session
            sessionQueue.async {
                captureSession.startRunning()
            }
        } catch {
            reportError("Camera initialization failed: \(error.localizedDescription)")
        }
    }

    private func reportError(_ message: String) {
        Task { @MainActor in
            self.onError?(message)
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
            readable.type == .qr,
            let value = readable.stringValue
        else {
            return
        }

        Task { @MainActor in
            let now = Date()
            if self.lastDeliveredValue == value && now.timeIntervalSince(self.lastDeliveredAt) < 2.0 {
                return
            }
            self.lastDeliveredValue = value
            self.lastDeliveredAt = now
            self.onCode?(value)
        }
    }
}
#endif
