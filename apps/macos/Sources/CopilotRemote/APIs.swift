import Foundation

struct TGUser: Decodable {
  let id: Int64
  let is_bot: Bool?
  let first_name: String?
  let username: String?
  var displayName: String { username.map { "@\($0)" } ?? first_name ?? String(id) }
}

struct TGUpdate: Decodable {
  struct Chat: Decodable { let type: String }
  struct Message: Decodable {
    let from: TGUser?
    let chat: Chat
  }
  let update_id: Int64
  let message: Message?
}

struct TelegramError: LocalizedError {
  let code: Int?
  let message: String
  var errorDescription: String? { message }
}

enum Telegram {
  static func isPlausibleToken(_ token: String) -> Bool {
    token.range(of: #"^\d{5,}:[A-Za-z0-9_-]{30,}$"#, options: .regularExpression) != nil
  }

  private struct Response<T: Decodable>: Decodable {
    let ok: Bool
    let result: T?
    let description: String?
    let error_code: Int?
  }

  static func call<T: Decodable>(_ token: String, _ method: String, _ body: [String: Any] = [:], timeout: TimeInterval = 40) async throws -> T {
    guard isPlausibleToken(token), let url = URL(string: "https://api.telegram.org/bot\(token)/\(method)") else {
      throw TelegramError(code: nil, message: "That doesn't look like a bot token (expected 123456789:ABC…).")
    }
    var req = URLRequest(url: url, timeoutInterval: timeout)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "content-type")
    req.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, _) = try await URLSession.shared.data(for: req)
    let res = try JSONDecoder().decode(Response<T>.self, from: data)
    guard res.ok, let result = res.result else {
      throw TelegramError(code: res.error_code, message: res.description ?? "Telegram error")
    }
    return result
  }

  static func getMe(_ token: String) async throws -> TGUser {
    try await call(token, "getMe", timeout: 15)
  }

  static func getUpdates(_ token: String, offset: Int64, timeout: Int) async throws -> [TGUpdate] {
    try await call(token, "getUpdates", ["offset": offset, "timeout": timeout, "allowed_updates": ["message"]], timeout: TimeInterval(timeout + 15))
  }

  @discardableResult
  static func sendMessage(_ token: String, chatId: Int64, text: String) async throws -> Bool {
    struct Sent: Decodable { let message_id: Int64 }
    let _: Sent = try await call(token, "sendMessage", ["chat_id": chatId, "text": text], timeout: 15)
    return true
  }
}

/// Client for the service's loopback HTTP API.
struct ServiceHealth: Decodable {
  let uptimeSec: Int
  let telegram: String
  let remoteMode: String
  let activeSessions: Int
  let vscodeInstances: Int
  let cloud: String
}

struct ServiceSession: Decodable, Identifiable {
  let ref: Int
  let id: String
  let agentType: String
  let repoName: String?
  let status: String
}

struct ServiceStatus: Decodable {
  let health: ServiceHealth
  let sessions: [ServiceSession]
  let pendingInteractions: Int
}

enum LocalAPI {
  private static func request(_ env: EnvFile, _ method: String, _ path: String, body: [String: Any]? = nil, timeout: TimeInterval = 3) throws -> URLRequest {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(env.port)\(path)")!, timeoutInterval: timeout)
    req.httpMethod = method
    req.setValue("Bearer \(env["CTR_SHARED_SECRET"] ?? "")", forHTTPHeaderField: "authorization")
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "content-type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    return req
  }

  private static func send<T: Decodable>(_ req: URLRequest) async throws -> T {
    let (data, res) = try await URLSession.shared.data(for: req)
    guard let http = res as? HTTPURLResponse, http.statusCode == 200 else {
      throw TelegramError(code: (res as? HTTPURLResponse)?.statusCode, message: "Service answered HTTP \((res as? HTTPURLResponse)?.statusCode ?? 0)")
    }
    return try JSONDecoder().decode(T.self, from: data)
  }

  static func isHealthy(port: Int) async -> Bool {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/health")!, timeoutInterval: 2)
    req.httpMethod = "GET"
    guard let (_, res) = try? await URLSession.shared.data(for: req) else { return false }
    return (res as? HTTPURLResponse)?.statusCode == 200
  }

  static func status(_ env: EnvFile) async throws -> ServiceStatus {
    try await send(request(env, "GET", "/v1/status"))
  }

  static func setMode(_ env: EnvFile, _ mode: String, source: String = "Mac app") async throws {
    struct R: Decodable { let remoteMode: String }
    let _: R = try await send(request(env, "POST", "/v1/mode", body: ["mode": mode, "source": source]))
  }

  static func testNotification(_ env: EnvFile) async throws -> Int {
    struct R: Decodable { let sent: Int? }
    let r: R = try await send(request(env, "POST", "/v1/notify/test", timeout: 15))
    return r.sent ?? 0
  }
}
