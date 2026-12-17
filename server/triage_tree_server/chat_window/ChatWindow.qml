import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Window
import QtWebEngine

ApplicationWindow {
    id: root
    width: 680
    height: 820
    minimumWidth: 380
    minimumHeight: 420
    // Shown by Python after saved geometry and maximized/fullscreen state are restored
    visible: false
    title: chatState ? chatState.windowTitle : "TriageTree Chat"

    property bool _chatPageReady: false
    property string _loadedThreadId: ""
    property bool _pendingSwitch: false
    property string _fallbackNavUrl: ""
    property string _loadError: ""
    property bool _zoomBadgeVisible: false
    property int _zoomBadgePercent: 100

    // Shared persistent profile with server URL config injection.
    // Instantiate WebEngineView via Loader only after webProfileProto.instance()
    // is ready so setProfile(null) is never called during QML finalization.
    WebEngineProfilePrototype {
        id: webProfileProto
        storageName: "triage-tree-chat"
    }
    property WebEngineProfile webProfile: null

    Component.onCompleted: {
        let prof = webProfileProto.instance()
        prof.userScripts.collection = [{
            name: "triageChatConfig",
            sourceCode: backend.injectionScript,
            injectionPoint: WebEngineScript.DocumentCreation,
            worldId: WebEngineScript.MainWorld
        }]
        webProfile = prof
    }

    function _activeWebView() {
        return webViewLoader.item
    }

    function _applyZoomFactor() {
        let v = _activeWebView()
        if (v && chatState) {
            v.zoomFactor = chatState.zoomFactor
        }
    }

    Timer {
        id: zoomBadgeTimer
        interval: 1200
        onTriggered: root._zoomBadgeVisible = false
    }

    function _syncThreadInPage(threadId) {
        let v = _activeWebView()
        if (!chatState || !v) return
        let targetTid = threadId || ""
        if (!_chatPageReady) {
            _pendingSwitch = true
            if (!v.loading && chatState.pageUrl && v.url.toString() !== chatState.pageUrl) {
                _loadedThreadId = targetTid
                _pendingSwitch = false
                _loadError = ""
                v.url = chatState.pageUrl
            }
            return
        }
        let arg = targetTid ? JSON.stringify(targetTid) : "null"
        let js = "(function() { return typeof window.__triageSetChatThread === 'function' ? window.__triageSetChatThread(" + arg + ") : false; })()"
        v.runJavaScript(js, function(handled) {
            if (handled) {
                root._loadedThreadId = targetTid
                root._pendingSwitch = false
                root._fallbackNavUrl = ""
                root._loadError = ""
                return
            }
            if (chatState && chatState.pageUrl) {
                let targetUrl = chatState.pageUrl
                let currentUrl = v.url.toString()
                if (currentUrl !== targetUrl && root._fallbackNavUrl !== targetUrl) {
                    root._chatPageReady = false
                    root._loadedThreadId = targetTid
                    root._pendingSwitch = false
                    root._fallbackNavUrl = targetUrl
                    root._loadError = ""
                    v.url = targetUrl
                } else {
                    root._pendingSwitch = false
                    root._loadError = "Chat page did not initialize its switch hook. Reload or rebuild the web bundle."
                }
            }
        })
    }

    function _raiseWindow() {
        if (backend) {
            backend.raiseWindow()
        } else {
            if (root.visibility === Window.Minimized || root.visibility === Window.Hidden || !root.visible) {
                root.showNormal()
            }
            root.raise()
            root.requestActivate()
        }
        let v = _activeWebView()
        if (v) v.forceActiveFocus()
    }

    Connections {
        target: chatState ?? null

        function onSwitchThreadRequested(threadId) {
            root._syncThreadInPage(threadId)
        }

        function onRaiseRequested() {
            root._raiseWindow()
        }

        function onDevToolsVisibleChanged(visible) {
            let v = root._activeWebView()
            if (visible) {
                if (v) v.devToolsView = devToolsView
                devToolsView.visible = true
            } else {
                devToolsView.visible = false
                if (v) v.devToolsView = null
            }
        }

        function onZoomFactorChanged() {
            root._applyZoomFactor()
        }

        function onZoomFeedbackRequested(factor) {
            root._zoomBadgePercent = Math.round(factor * 100)
            root._zoomBadgeVisible = true
            zoomBadgeTimer.restart()
        }
    }

    Shortcut {
        sequences: ["F12", "Ctrl+Shift+I"]
        onActivated: if (backend) backend.toggleDevTools()
    }

    Shortcut {
        sequences: ["Ctrl+R", "F5"]
        onActivated: {
            let v = root._activeWebView()
            if (v) v.reload()
        }
    }

    Shortcut {
        sequences: ["Ctrl++", "Ctrl+=", "Ctrl+Shift+=", "Ctrl+Shift++"]
        onActivated: if (backend) backend.zoomIn()
    }

    Shortcut {
        sequences: ["Ctrl+-", "Ctrl+Shift+-", "Ctrl+Shift+_"]
        onActivated: if (backend) backend.zoomOut()
    }

    Shortcut {
        sequences: ["Ctrl+0"]
        autoRepeat: false
        onActivated: if (backend) backend.resetZoom()
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 0

        Rectangle {
            Layout.fillWidth: true
            implicitHeight: errorBannerRow.implicitHeight + 12
            visible: root._loadError.length > 0
            color: "#fdf0ef"

            RowLayout {
                id: errorBannerRow
                anchors.fill: parent
                anchors.leftMargin: 12
                anchors.rightMargin: 12
                spacing: 8

                Label {
                    Layout.fillWidth: true
                    text: root._loadError
                    color: "#9e2f2f"
                    wrapMode: Text.Wrap
                    font.pixelSize: 12
                }

                Button {
                    text: "Reload"
                    onClicked: {
                        let v = root._activeWebView()
                        root._loadError = ""
                        root._fallbackNavUrl = ""
                        if (v && chatState && chatState.pageUrl) {
                            root._loadedThreadId = chatState.threadId || ""
                            root._pendingSwitch = false
                            v.url = chatState.pageUrl
                        } else if (v) {
                            v.reload()
                        }
                    }
                }
            }
        }

        SplitView {
            id: contentSplit
            Layout.fillWidth: true
            Layout.fillHeight: true
            orientation: Qt.Vertical

            Item {
                id: chatViewContainer
                objectName: "chatViewContainer"
                SplitView.fillWidth: true
                SplitView.fillHeight: true

                Loader {
                    id: webViewLoader
                    anchors.fill: parent
                    active: root.webProfile !== null
                    sourceComponent: WebEngineView {
                        id: webView
                        profile: root.webProfile
                        settings.javascriptCanAccessClipboard: true
                        settings.javascriptCanPaste: true

                        Component.onCompleted: {
                            if (chatState) {
                                webView.zoomFactor = chatState.zoomFactor
                            }
                            if (chatState && chatState.pageUrl) {
                                root._loadedThreadId = chatState.threadId || ""
                                root._pendingSwitch = false
                                root._fallbackNavUrl = ""
                                root._loadError = ""
                                webView.url = chatState.pageUrl
                            }
                        }

                        onLoadingChanged: function(loadReq) {
                            if (loadReq.status === WebEngineView.LoadSucceededStatus) {
                                if (chatState) {
                                    webView.zoomFactor = chatState.zoomFactor
                                }
                                let currentUrl = webView.url.toString()
                                let internal = backend ? backend.isInternalUrl(currentUrl) : true
                                root._chatPageReady = internal
                                if (!internal) {
                                    root._loadError = "Blocked non-internal URL: " + currentUrl
                                    return
                                }
                                root._loadError = ""
                                webView.forceActiveFocus()
                                // Only sync via JS if a thread switch arrived while the page was loading
                                if (root._pendingSwitch && chatState && chatState.threadId !== root._loadedThreadId) {
                                    root._syncThreadInPage(chatState.threadId)
                                }
                            } else if (loadReq.status === WebEngineView.LoadFailedStatus) {
                                root._chatPageReady = false
                                root._loadError = loadReq.errorString || "Failed to load chat page"
                                console.log("Chat page load failed: " + root._loadError)
                            }
                        }

                        onNavigationRequested: function(request) {
                            let targetUrl = request.url.toString()
                            if (request.isMainFrame && backend && !backend.isInternalUrl(targetUrl)) {
                                request.reject()
                                backend.openInSystemBrowser(targetUrl)
                            }
                        }

                        onNewWindowRequested: function(request) {
                            if (backend) {
                                backend.openInSystemBrowser(request.requestedUrl.toString())
                            }
                        }

                        onTitleChanged: {
                            if (backend) {
                                backend.updateTitle(title)
                            }
                        }

                        onJavaScriptConsoleMessage: function(level, message, lineNumber, sourceId) {
                            let tag = level === 0 ? "js:info" : level === 1 ? "js:warn" : "js:error"
                            console.log(tag + ": " + message)
                        }
                    }
                }

                Rectangle {
                    id: zoomBadge
                    anchors.top: parent.top
                    anchors.right: parent.right
                    anchors.topMargin: 12
                    anchors.rightMargin: 12
                    z: 10
                    enabled: false
                    radius: 6
                    color: Qt.rgba(0.09, 0.11, 0.14, 0.88)
                    border.width: 1
                    border.color: Qt.rgba(1, 1, 1, 0.16)
                    implicitWidth: zoomBadgeLabel.implicitWidth + 18
                    implicitHeight: zoomBadgeLabel.implicitHeight + 10
                    opacity: root._zoomBadgeVisible ? 1.0 : 0.0
                    visible: opacity > 0

                    Behavior on opacity {
                        NumberAnimation { duration: 150 }
                    }

                    Label {
                        id: zoomBadgeLabel
                        anchors.centerIn: parent
                        text: root._zoomBadgePercent + "%"
                        color: "#f3f4f6"
                        font.pixelSize: 12
                        font.weight: Font.Medium
                    }
                }
            }

            WebEngineView {
                id: devToolsView
                objectName: "devToolsView"
                SplitView.fillWidth: true
                SplitView.preferredHeight: contentSplit.height / 3
                visible: false
                onWindowCloseRequested: if (backend) backend.toggleDevTools()
            }
        }
    }
}
