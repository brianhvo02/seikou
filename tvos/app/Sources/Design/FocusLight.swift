// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/**
 * How focus looks: a blue light. The thing in focus lifts, takes a blue rim and throws light below it. With Reduce
 * Motion it keeps its size.
 */
struct FocusLight: ViewModifier {
    let focused: Bool
    var cornerRadius: CGFloat = Theme.cardRadius
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let lifted: CGFloat = 1.09
    static let rimWidth: CGFloat = 5

    static func scale(focused: Bool, reduceMotion: Bool) -> CGFloat {
        focused && !reduceMotion ? lifted : 1
    }

    func body(content: Content) -> some View {
        content.modifier(FocusLightLook(focused: focused, reduceMotion: reduceMotion, cornerRadius: cornerRadius))
    }
}

/** `FocusLight` with the motion setting given, which the environment does not let a test set. */
struct FocusLightLook: ViewModifier {
    let focused: Bool
    let reduceMotion: Bool
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        content
            .background {
                // the light: what reaches 70 pt below, cast by a shape the content covers
                RoundedRectangle(cornerRadius: cornerRadius)
                    .fill(Theme.night)
                    .shadow(color: Theme.laser.opacity(focused ? 0.55 : 0), radius: 35, x: 0, y: 35)
                    .opacity(focused ? 1 : 0)
            }
            .overlay {
                // outside the content, so that it hides none of it
                RoundedRectangle(cornerRadius: cornerRadius + FocusLight.rimWidth)
                    .strokeBorder(Theme.laserStrong, lineWidth: FocusLight.rimWidth)
                    .padding(-FocusLight.rimWidth)
                    .opacity(focused ? 1 : 0)
            }
            .scaleEffect(FocusLight.scale(focused: focused, reduceMotion: reduceMotion))
            .zIndex(focused ? 1 : 0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: focused)
    }
}

/** A button that shows focus as the light does: quiet until it is in focus, then ice with dark words. */
struct LightButtonStyle: ButtonStyle {
    static let cornerRadius: CGFloat = 14

    func makeBody(configuration: Configuration) -> some View {
        Face(configuration: configuration)
    }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.isFocused) private var focused
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label
                .font(Theme.font(Theme.body, weight: 600))
                .foregroundStyle(focused ? Theme.onLaser : Theme.ice)
                .padding(.horizontal, 38)
                .padding(.vertical, 18)
                .background(focused ? Theme.ice : Theme.ice.opacity(0.12), in: RoundedRectangle(cornerRadius: LightButtonStyle.cornerRadius))
                .opacity(enabled ? 1 : 0.45)
                .modifier(FocusLight(focused: focused, cornerRadius: LightButtonStyle.cornerRadius))
        }
    }
}
