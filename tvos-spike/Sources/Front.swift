// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** What the screens ask of the script ("pair CODE", "list PATH", "open ID", "close", "forget"), collected each frame. */
final class Front {
    static let shared = Front()
    private let lock = NSLock()
    private var queue: [String] = []
    func push(_ c: String) { lock.lock(); queue.append(c); lock.unlock() }
    func take() -> String { lock.lock(); defer { queue.removeAll(); lock.unlock() }; return queue.joined(separator: "\n") }
}

/** What the script says is on screen. */
struct FrontState: Decodable {
    struct Folder: Decodable, Identifiable { let name: String; let path: String; let discs: Int; var id: String { path } }
    struct Disc: Decodable, Identifiable { let id: String; let name: String; let kind: String; let gb: Double }
    var screen = "starting"
    var path = ""
    var folders: [Folder] = []
    var discs: [Disc] = []
    var message = ""
    var busy = false
    enum CodingKeys: String, CodingKey { case screen, path, folders, discs, message, busy }
    init() {}
    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        screen = try c.decode(String.self, forKey: .screen)
        path = (try? c.decode(String.self, forKey: .path)) ?? ""
        folders = (try? c.decode([Folder].self, forKey: .folders)) ?? []
        discs = (try? c.decode([Disc].self, forKey: .discs)) ?? []
        message = (try? c.decode(String.self, forKey: .message)) ?? ""
        busy = (try? c.decode(Bool.self, forKey: .busy)) ?? false
    }
}

private let navy = Color(red: 0.035, green: 0.06, blue: 0.13)
private let laser = Color(red: 0.36, green: 0.66, blue: 1.0)

/** Pairing: the code an owner made on the NAS; the rendezvous service says where that NAS is. */
struct PairView: View {
    let state: FrontState
    @State private var code = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            Text("Seikou").font(.system(size: 76, weight: .semibold))
            Text("Pair with your NAS").font(.title2)
            Text("Make a pairing code on a device that is already paired (People, then Invite), or on the NAS itself, and enter it here.")
                .font(.body).foregroundColor(.white.opacity(0.7)).frame(maxWidth: 900, alignment: .leading)
            TextField("Pairing code", text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().frame(maxWidth: 700)
            Button(state.busy ? "Pairing…" : "Pair") { Front.shared.push("pair " + code) }.disabled(state.busy || code.count < 12)
            if !state.message.isEmpty { Text(state.message).foregroundColor(.orange) }
        }
        .padding(120).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).background(navy.ignoresSafeArea())
    }
}

/** The NAS's folders and discs; a disc opens and plays. */
struct LibraryView: View {
    let state: FrontState
    private var parent: String { state.path.split(separator: "/").dropLast().joined(separator: "/") }
    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(state.path.isEmpty ? "Library" : String(state.path.split(separator: "/").last ?? "")).font(.system(size: 52, weight: .semibold)).lineLimit(1)
            if !state.message.isEmpty { Text(state.message).foregroundColor(.orange) }
            if state.busy { ProgressView() }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(state.folders) { f in
                        Button { Front.shared.push("list " + f.path) } label: {
                            HStack { Image(systemName: "folder"); Text(f.name).lineLimit(1); Spacer(); Text("\(f.discs)").foregroundColor(.white.opacity(0.6)) }
                        }
                    }
                    ForEach(state.discs) { d in
                        Button { Front.shared.push("open " + d.id) } label: {
                            HStack { Image(systemName: "opticaldisc").foregroundColor(laser); Text(d.name).lineLimit(1); Spacer(); Text("\(d.kind)  \(d.gb >= 1 ? String(format: "%.0f GB", d.gb) : String(format: "%.0f MB", d.gb * 1000))").foregroundColor(.white.opacity(0.6)) }
                        }
                    }
                    if state.path.isEmpty {
                        Button("Reload") { Front.shared.push("list ") }
                        Button("Forget this NAS") { Front.shared.push("forget") }
                    }
                }.padding(.horizontal, 8)
            }
        }
        .padding(.horizontal, 90).padding(.top, 60).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).background(navy.ignoresSafeArea())
        .backToParent(state.path.isEmpty ? nil : parent)
    }
}

private extension View {
    /** Inside a folder the remote's back button goes up one folder; at the top it is left to the system, which leaves the app. */
    @ViewBuilder func backToParent(_ parent: String?) -> some View {
        if let p = parent { onExitCommand { Front.shared.push("list " + p) } } else { self }
    }
}
