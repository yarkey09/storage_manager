import AppKit
import Photos

struct Request: Decodable {
    let operation: String
    let assetId: String?
    let allowNetwork: Bool?
    let start: Int?
    let limit: Int?
}

struct Entry: Encodable {
    let assetId: String
    let name: String
    let mediaType: String
    let modifiedAt: String?
}

struct Reply: Encodable {
    let authorization: String?
    let entries: [Entry]?
    let total: Int?
    let media: String?
    let code: String?
    let message: String?

    init(authorization: String? = nil, entries: [Entry]? = nil, total: Int? = nil, media: String? = nil,
         code: String? = nil, message: String? = nil) {
        self.authorization = authorization
        self.entries = entries
        self.total = total
        self.media = media
        self.code = code
        self.message = message
    }
}

let argument = CommandLine.arguments.dropFirst().first
guard let argument else { exit(2) }
let requestURL = URL(fileURLWithPath: argument)
let directory = requestURL.deletingLastPathComponent()
let application = NSApplication.shared

func finish(_ reply: Reply) -> Never {
    do {
        try JSONEncoder().encode(reply).write(to: directory.appendingPathComponent("reply.json"), options: .atomic)
        exit(0)
    } catch {
        exit(2)
    }
}

func permission(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "authorized"
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    default: return "denied"
    }
}

func original(_ asset: PHAsset) -> PHAssetResource? {
    let type: PHAssetResourceType = asset.mediaType == .video ? .video : .photo
    return PHAssetResource.assetResources(for: asset).first { $0.type == type }
}

func unavailable(_ allowNetwork: Bool) -> Reply {
    Reply(code: allowNetwork ? "PHOTOS_MEDIA_UNAVAILABLE" : "PHOTOS_LOCAL_MEDIA_UNAVAILABLE",
          message: allowNetwork ? "无法从系统图库读取原件，请检查 iCloud 照片和网络"
                                : "原件在本机不可读；如果原件位于 iCloud，可允许下载后重试")
}

func process(_ request: Request) {
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    if request.operation == "status" { finish(Reply(authorization: permission(status))) }
    if request.operation == "authorize" {
        if status != .notDetermined { finish(Reply(authorization: permission(status))) }
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { finish(Reply(authorization: permission($0))) }
        return
    }
    guard status == .authorized else {
        finish(Reply(code: "PHOTOS_UNAUTHORIZED", message: "请在系统设置 → 隐私与安全性 → 照片中允许影格访问图库"))
    }
    if request.operation == "list" {
        let options = PHFetchOptions()
        options.predicate = NSPredicate(format: "mediaType IN %@", [PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue])
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let assets = PHAsset.fetchAssets(with: options)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions.insert(.withFractionalSeconds)
        var entries: [Entry] = []
        let start = min(max(0, request.start ?? 0), assets.count)
        let count = min(max(0, request.limit ?? assets.count), assets.count - start)
        entries.reserveCapacity(count)
        for i in start..<(start + count) {
            let asset = assets.object(at: i)
            let video = asset.mediaType == .video
            entries.append(Entry(assetId: asset.localIdentifier,
                                 name: autoreleasepool {
                                     original(asset)?.originalFilename ?? (video ? "视频" : "照片")
                                 },
                                 mediaType: video ? "video" : "image",
                                 modifiedAt: (asset.modificationDate ?? asset.creationDate).map { formatter.string(from: $0) }))
        }
        finish(Reply(entries: entries, total: assets.count))
    }
    guard let assetId = request.assetId,
          let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else {
        finish(Reply(code: "PHOTOS_ASSET_NOT_FOUND", message: "系统图库中已找不到此项目，请刷新清单"))
    }
    if request.operation == "thumbnail" || request.operation == "image" {
        let analysis = request.operation == "image"
        let options = PHImageRequestOptions()
        options.isSynchronous = true
        options.isNetworkAccessAllowed = analysis && request.allowNetwork == true
        options.deliveryMode = analysis ? .highQualityFormat : .fastFormat
        options.resizeMode = analysis ? .exact : .fast
        let size = analysis ? 768 : 160
        var result: Data?
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: size, height: size),
                                              contentMode: .aspectFit, options: options) { image, info in
            if analysis && (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
            if let image, let tiff = image.tiffRepresentation,
               let bitmap = NSBitmapImageRep(data: tiff) {
                result = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.82])
            }
        }
        guard let result else { finish(unavailable(options.isNetworkAccessAllowed)) }
        let name = "media.jpg"
        do {
            try result.write(to: directory.appendingPathComponent(name), options: .atomic)
            finish(Reply(media: name))
        } catch {
            finish(Reply(code: "PHOTOS_TEMP_WRITE_FAILED", message: "无法保存临时预览"))
        }
    }
    if request.operation == "export", let resource = original(asset) {
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = request.allowNetwork == true
        let originalExt = (resource.originalFilename as NSString).pathExtension.lowercased()
        let fallback = asset.mediaType == .video ? "mov" : "jpg"
        let ext = originalExt.range(of: "^[a-z0-9]{1,12}$", options: .regularExpression) != nil ? originalExt : fallback
        let name = "media." + ext
        PHAssetResourceManager.default().writeData(for: resource, toFile: directory.appendingPathComponent(name),
                                                   options: options) { error in
            if let error = error as NSError? {
                if error.domain == PHPhotosErrorDomain && error.code == PHPhotosError.Code.networkAccessRequired.rawValue {
                    finish(Reply(code: "PHOTOS_LOCAL_MEDIA_UNAVAILABLE",
                                 message: "原件位于 iCloud，可允许下载后重试"))
                }
                finish(unavailable(options.isNetworkAccessAllowed))
            }
            finish(Reply(media: name))
        }
        return
    }
    finish(Reply(code: "PHOTOS_MEDIA_UNAVAILABLE", message: "系统图库没有可读取的媒体资源"))
}

guard let request = try? JSONDecoder().decode(Request.self, from: Data(contentsOf: requestURL)) else {
    finish(Reply(code: "PHOTOS_INVALID_REQUEST", message: "无法读取图库请求"))
}
DispatchQueue.global().asyncAfter(deadline: .now() + (request.allowNetwork == true ? 880 : 110)) {
    finish(Reply(code: "PHOTOS_TIMEOUT", message: "读取系统图库超时"))
}
DispatchQueue.main.async { process(request) }
application.run()
