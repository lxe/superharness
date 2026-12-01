import SwiftUI
import WidgetKit

@main
struct SuperHarnessWidgetsBundle: WidgetBundle {
    var body: some Widget {
        #if canImport(ActivityKit)
        SuperHarnessLiveActivity()
        #endif
    }
}
