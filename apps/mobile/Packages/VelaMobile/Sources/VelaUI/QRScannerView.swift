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
                        title: VelaL10n.tr("Camera Unavailable"),
                        message: VelaL10n.tr("This device does not expose a live camera. Close this sheet and tap Paste Pairing Link or enter your Bridge URL and token manually.")
                    )
                } else {
                    switch authorizationStatus {
                    case .authorized:
                        liveScannerSurface
                    case .notDetermined:
                        ProgressView(VelaL10n.r("Requesting camera access…"))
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
            .navigationTitle(VelaL10n.r("Scan Bridge QR"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(VelaL10n.r("Cancel")) { dismiss() }
                }
            }
        }
    }

    private var liveScannerSurface: some View {
        ZStack {
            if let cameraError {
                unavailableCard(title: VelaL10n.tr("Scanner Error"), message: cameraError)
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
                        Text(VelaL10n.r("Point at the QR code from `bun run bridge:pair`"))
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
            Text(VelaL10n.r("Camera Access Required"))
                .font(.title3.weight(.semibold))
            Text(VelaL10n.r("Allow camera access in Settings to scan your Vela Host Bridge QR code, or paste the pairing link instead."))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                Link(VelaL10n.r("Open Settings"), destination: settingsURL)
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
            Button(VelaL10n.r("Close")) { dismiss() }
                .buttonStyle(.glassProminent)
        }
        .padding(28)
    }

    private func handleRawQRCode(_ raw: String) -> Bool {
        do {
            let link = try VelaDeepLink.parse(raw)
            guard case .pair(let payload) = link else {
                scanBanner = VelaL10n.tr("Scanned a terminal link instead of a pairing QR code.")
                return false
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onScanned(payload)
            dismiss()
            return true
        } catch {
            scanBanner = error.localizedDescription
            return false
        }
    }
}

private struct QRCameraPreview: UIViewControllerRepresentable {
    let onCode: @MainActor (String) -> Bool
    let onError: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        let controller = QRCameraViewController()
        controller.onCode = onCode
        controller.onError = onError
        return controller
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {
        uiViewController.onCode = onCode
        uiViewController.onError = onError
    }
}

/// Queue-isolated `AVCaptureSession` controller keeping all camera configuration
/// and start/stop calls off the main thread while stopping immediately on a valid scan.
private final class QRCaptureSessionController: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "si.velab.Vela.qr-scanner")

    private var isConfigured = false
    private var isVisible = false
    private var isDelivered = false

    private var onRawCode: (@MainActor (String) -> Bool)?
    private var onError: (@MainActor (String) -> Void)?

    func configure(
        onRawCode: @escaping @MainActor (String) -> Bool,
        onError: @escaping @MainActor (String) -> Void
    ) {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.onRawCode = onRawCode
            self.onError = onError
            guard !self.isConfigured else {
                if self.isVisible && !self.isDelivered && !self.session.isRunning {
                    self.session.startRunning()
                }
                return
            }

            guard let device = AVCaptureDevice.default(for: .video) else {
                self.deliverError(VelaL10n.tr("No rear camera is available on this device."))
                return
            }

            var configuredSuccessfully = false
            self.session.beginConfiguration()
            do {
                let input = try AVCaptureDeviceInput(device: device)
                guard self.session.canAddInput(input) else {
                    self.session.commitConfiguration()
                    self.deliverError(VelaL10n.tr("Unable to attach camera input to QR capture session."))
                    return
                }
                self.session.addInput(input)

                let output = AVCaptureMetadataOutput()
                guard self.session.canAddOutput(output) else {
                    self.session.commitConfiguration()
                    self.deliverError(VelaL10n.tr("Unable to attach QR metadata output."))
                    return
                }
                self.session.addOutput(output)
                output.setMetadataObjectsDelegate(self, queue: .main)
                if output.availableMetadataObjectTypes.contains(.qr) {
                    output.metadataObjectTypes = [.qr]
                }
                configuredSuccessfully = true
            } catch {
                self.session.commitConfiguration()
                let detail = error.localizedDescription
                self.deliverError(VelaL10n.tr("Camera initialization failed: \(detail)"))
                return
            }
            self.session.commitConfiguration()

            guard configuredSuccessfully else { return }
            self.isConfigured = true
            if self.isVisible && !self.isDelivered && !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func setVisible(_ visible: Bool) {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.isVisible = visible
            if visible {
                if self.isConfigured && !self.isDelivered && !self.session.isRunning {
                    self.session.startRunning()
                }
            } else if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    func markDeliveredAndStop() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.isDelivered = true
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    private func deliverError(_ message: String) {
        let errorHandler = onError
        Task { @MainActor in
            errorHandler?(message)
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

        Task { @MainActor [weak self] in
            guard let self, let handler = self.onRawCode else { return }
            if handler(value) {
                self.markDeliveredAndStop()
            }
        }
    }
}

private final class QRCameraViewController: UIViewController {
    var onCode: (@MainActor (String) -> Bool)?
    var onError: (@MainActor (String) -> Void)?

    private let captureController = QRCaptureSessionController()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var hasAcceptedCode = false
    private var lastRejectedValue: String?
    private var lastRejectedAt: Date = .distantPast

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let preview = AVCaptureVideoPreviewLayer(session: captureController.session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        self.previewLayer = preview

        captureController.configure(
            onRawCode: { [weak self] raw in
                guard let self, !self.hasAcceptedCode else { return true }
                let now = Date()
                if self.lastRejectedValue == raw && now.timeIntervalSince(self.lastRejectedAt) < 2.0 {
                    return false
                }
                let accepted = self.onCode?(raw) ?? false
                if accepted {
                    self.hasAcceptedCode = true
                } else {
                    self.lastRejectedValue = raw
                    self.lastRejectedAt = now
                }
                return accepted
            },
            onError: { [weak self] message in
                self?.onError?(message)
            }
        )
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        captureController.setVisible(true)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        captureController.setVisible(false)
    }
}
#endif
