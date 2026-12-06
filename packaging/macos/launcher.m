#import <AppKit/AppKit.h>

int main(void) {
    @autoreleasepool {
        NSURL *script = [NSBundle.mainBundle URLForResource:@"launch" withExtension:@"command"];
        if (script) {
            NSTask *task = [NSTask new];
            task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/open"];
            task.arguments = @[@"-b", @"com.apple.Terminal", script.path];
            if ([task launchAndReturnError:nil]) {
                [task waitUntilExit];
                if (task.terminationStatus == 0) return 0;
            }
        }
        [NSApplication sharedApplication];
        [NSApp activateIgnoringOtherApps:YES];
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"无法启动 Claude Gateway";
        alert.informativeText = @"请确认终端可用，并重新安装完整的 Claude Gateway 应用。";
        [alert runModal];
        return 1;
    }
}
