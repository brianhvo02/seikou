// What one call from the script into the app and back costs, two ways: a block (the Objective-C bridge the spike uses)
// and a plain C callback (the C API), since a native interpreter loop returns to the script for every native method.
import Foundation
import JavaScriptCore

func crossingBench(_ say: (String) -> Void) {
    guard let ctx = JSContext() else { return }
    let block: @convention(block) (Int32, Int32) -> Int32 = { a, b in a &+ b }
    ctx.setObject(block, forKeyedSubscript: "viaBlock" as NSString)
    let callback: JSObjectCallAsFunctionCallback = { c, _, _, n, args, _ in
        let a = n > 0 ? JSValueToNumber(c, args![0], nil) : 0
        let b = n > 1 ? JSValueToNumber(c, args![1], nil) : 0
        return JSValueMakeNumber(c, a + b)
    }
    let name = JSStringCreateWithUTF8CString("viaC")
    let fn = JSObjectMakeFunctionWithCallback(ctx.jsGlobalContextRef, name, callback)
    JSObjectSetProperty(ctx.jsGlobalContextRef, JSContextGetGlobalObject(ctx.jsGlobalContextRef), name, fn, 0, nil)
    JSStringRelease(name)
    let js = "(function (f) { var n = 200000, x = 0, t0 = Date.now(); for (var i = 0; i < n; i++) x = f(x & 1023, i); return (Date.now() - t0) * 1e6 / n; })"
    for which in ["viaBlock", "viaC"] {
        let ns = ctx.evaluateScript("\(js)(\(which))")?.toDouble() ?? -1
        say("a call into the app and back, \(which): \(String(format: "%.0f", ns)) ns")
    }
    let empty = ctx.evaluateScript("\(js)(function (a, b) { return a + b; })")?.toDouble() ?? -1
    say("the same loop calling a script function: \(String(format: "%.0f", empty)) ns")
}
