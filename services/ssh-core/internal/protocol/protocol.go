package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"

	"dolssh/services/ssh-core/pkg/coretypes"
)

type CommandType = coretypes.CommandType
type EventType = coretypes.EventType
type StreamType = coretypes.StreamType

const (
	CommandHealth                      = coretypes.CommandHealth
	CommandConnect                     = coretypes.CommandConnect
	CommandTailnetTest                 = coretypes.CommandTailnetTest
	CommandTailnetForget               = coretypes.CommandTailnetForget
	CommandTailnetDisconnect           = coretypes.CommandTailnetDisconnect
	CommandTailnetCancel               = coretypes.CommandTailnetCancel
	CommandTailnetSnapshot             = coretypes.CommandTailnetSnapshot
	CommandTailnetConfigure            = coretypes.CommandTailnetConfigure
	CommandTailnetForwardOpen          = coretypes.CommandTailnetForwardOpen
	CommandTailnetForwardClose         = coretypes.CommandTailnetForwardClose
	CommandAWSConnect                  = coretypes.CommandAWSConnect
	CommandLocalConnect                = coretypes.CommandLocalConnect
	CommandSerialConnect               = coretypes.CommandSerialConnect
	CommandSerialListPorts             = coretypes.CommandSerialListPorts
	CommandSerialControl               = coretypes.CommandSerialControl
	CommandKeyboardInteractiveRespond  = coretypes.CommandKeyboardInteractiveRespond
	CommandHostKeyTrustRespond         = coretypes.CommandHostKeyTrustRespond
	CommandControlSignal               = coretypes.CommandControlSignal
	CommandResize                      = coretypes.CommandResize
	CommandFlowStart                   = coretypes.CommandFlowStart
	CommandFlowStop                    = coretypes.CommandFlowStop
	CommandFlowAck                     = coretypes.CommandFlowAck
	CommandFlowVisibility              = coretypes.CommandFlowVisibility
	CommandDisconnect                  = coretypes.CommandDisconnect
	CommandProbeHostKey                = coretypes.CommandProbeHostKey
	CommandInspectCertificate          = coretypes.CommandInspectCertificate
	CommandGeneratePrivateKey          = coretypes.CommandGeneratePrivateKey
	CommandInspectPrivateKey           = coretypes.CommandInspectPrivateKey
	CommandInstallAuthorizedKey        = coretypes.CommandInstallAuthorizedKey
	CommandPortForwardStart            = coretypes.CommandPortForwardStart
	CommandSSMPortForwardStart         = coretypes.CommandSSMPortForwardStart
	CommandPortForwardStop             = coretypes.CommandPortForwardStop
	CommandSSMPortForwardStop          = coretypes.CommandSSMPortForwardStop
	CommandSFTPConnect                 = coretypes.CommandSFTPConnect
	CommandSFTPAttach                  = coretypes.CommandSFTPAttach
	CommandSFTPDisconnect              = coretypes.CommandSFTPDisconnect
	CommandSFTPList                    = coretypes.CommandSFTPList
	CommandSFTPMkdir                   = coretypes.CommandSFTPMkdir
	CommandSFTPRename                  = coretypes.CommandSFTPRename
	CommandSFTPChmod                   = coretypes.CommandSFTPChmod
	CommandSFTPChown                   = coretypes.CommandSFTPChown
	CommandSFTPListPrincipals          = coretypes.CommandSFTPListPrincipals
	CommandSFTPDelete                  = coretypes.CommandSFTPDelete
	CommandSFTPReadFile                = coretypes.CommandSFTPReadFile
	CommandSFTPWriteFile               = coretypes.CommandSFTPWriteFile
	CommandSFTPTransferStart           = coretypes.CommandSFTPTransferStart
	CommandSFTPTransferCancel          = coretypes.CommandSFTPTransferCancel
	CommandSFTPTransferPause           = coretypes.CommandSFTPTransferPause
	CommandSFTPTransferResume          = coretypes.CommandSFTPTransferResume
	CommandContainersConnect           = coretypes.CommandContainersConnect
	CommandContainersDisconnect        = coretypes.CommandContainersDisconnect
	CommandContainersList              = coretypes.CommandContainersList
	CommandContainersInspect           = coretypes.CommandContainersInspect
	CommandContainersLogs              = coretypes.CommandContainersLogs
	CommandContainersStart             = coretypes.CommandContainersStart
	CommandContainersStop              = coretypes.CommandContainersStop
	CommandContainersRestart           = coretypes.CommandContainersRestart
	CommandContainersRemove            = coretypes.CommandContainersRemove
	CommandContainersStats             = coretypes.CommandContainersStats
	CommandContainersSearchLogs        = coretypes.CommandContainersSearchLogs
	CommandTerminalAutocompletePrepare = coretypes.CommandTerminalAutocompletePrepare
	CommandTerminalAutocompleteRefresh = coretypes.CommandTerminalAutocompleteRefresh
	CommandTerminalAutocompleteStop    = coretypes.CommandTerminalAutocompleteStop
	CommandTerminalCompletionQuery     = coretypes.CommandTerminalCompletionQuery
	CommandHostMetricsQuery            = coretypes.CommandHostMetricsQuery
	CommandShellIntegrationInstall     = coretypes.CommandShellIntegrationInstall
	CommandShellIntegrationReinject    = coretypes.CommandShellIntegrationReinject
	CommandCancelRunCommand            = coretypes.CommandCancelRunCommand
	CommandRunCommand                  = coretypes.CommandRunCommand
	CommandTmuxConnect                 = coretypes.CommandTmuxConnect
	CommandTmuxSplitPane               = coretypes.CommandTmuxSplitPane
	CommandTmuxNewWindow               = coretypes.CommandTmuxNewWindow
	CommandTmuxSelectWindow            = coretypes.CommandTmuxSelectWindow
	CommandTmuxSelectPane              = coretypes.CommandTmuxSelectPane
	CommandTmuxKillPane                = coretypes.CommandTmuxKillPane
	CommandTmuxKillWindow              = coretypes.CommandTmuxKillWindow
	CommandTmuxKillSession             = coretypes.CommandTmuxKillSession
	CommandTmuxRefreshSessions         = coretypes.CommandTmuxRefreshSessions
	CommandTmuxRenameWindow            = coretypes.CommandTmuxRenameWindow
	CommandTmuxDetach                  = coretypes.CommandTmuxDetach
	CommandTmuxCommand                 = coretypes.CommandTmuxCommand
)

const (
	EventStatus                         = coretypes.EventStatus
	EventConnected                      = coretypes.EventConnected
	EventData                           = coretypes.EventData
	EventError                          = coretypes.EventError
	EventClosed                         = coretypes.EventClosed
	EventLatency                        = coretypes.EventLatency
	EventConnectionHopProgress          = coretypes.EventConnectionHopProgress
	EventSerialPortsListed              = coretypes.EventSerialPortsListed
	EventSerialControlCompleted         = coretypes.EventSerialControlCompleted
	EventHostKeyProbed                  = coretypes.EventHostKeyProbed
	EventCertificateInspected           = coretypes.EventCertificateInspected
	EventPrivateKeyGenerated            = coretypes.EventPrivateKeyGenerated
	EventPrivateKeyInspected            = coretypes.EventPrivateKeyInspected
	EventAuthorizedKeyInstalled         = coretypes.EventAuthorizedKeyInstalled
	EventKeyboardInteractiveChallenge   = coretypes.EventKeyboardInteractiveChallenge
	EventHostKeyTrustChallenge          = coretypes.EventHostKeyTrustChallenge
	EventKeyboardInteractiveResolved    = coretypes.EventKeyboardInteractiveResolved
	EventSSHBanner                      = coretypes.EventSSHBanner
	EventPortForwardStarted             = coretypes.EventPortForwardStarted
	EventPortForwardStopped             = coretypes.EventPortForwardStopped
	EventPortForwardError               = coretypes.EventPortForwardError
	EventSFTPConnected                  = coretypes.EventSFTPConnected
	EventSFTPDisconnected               = coretypes.EventSFTPDisconnected
	EventSFTPListed                     = coretypes.EventSFTPListed
	EventSFTPFileRead                   = coretypes.EventSFTPFileRead
	EventSFTPAck                        = coretypes.EventSFTPAck
	EventSFTPError                      = coretypes.EventSFTPError
	EventSFTPSudoStatus                 = coretypes.EventSFTPSudoStatus
	EventSFTPPrincipalsListed           = coretypes.EventSFTPPrincipalsListed
	EventSFTPTransferProgress           = coretypes.EventSFTPTransferProgress
	EventSFTPTransferCompleted          = coretypes.EventSFTPTransferCompleted
	EventSFTPTransferFailed             = coretypes.EventSFTPTransferFailed
	EventSFTPTransferCancelled          = coretypes.EventSFTPTransferCancelled
	EventContainersConnected            = coretypes.EventContainersConnected
	EventContainersDisconnected         = coretypes.EventContainersDisconnected
	EventContainersListed               = coretypes.EventContainersListed
	EventContainersInspected            = coretypes.EventContainersInspected
	EventContainersLogs                 = coretypes.EventContainersLogs
	EventContainersActionCompleted      = coretypes.EventContainersActionCompleted
	EventContainersStats                = coretypes.EventContainersStats
	EventContainersLogsSearched         = coretypes.EventContainersLogsSearched
	EventContainersError                = coretypes.EventContainersError
	EventTerminalAutocompleteCapability = coretypes.EventTerminalAutocompleteCapability
	EventTerminalAutocompleteSnapshot   = coretypes.EventTerminalAutocompleteSnapshot
	EventTerminalAutocompleteShellState = coretypes.EventTerminalAutocompleteShellState
	EventTerminalCompletionResult       = coretypes.EventTerminalCompletionResult
	EventHostMetricsResult              = coretypes.EventHostMetricsResult
	EventRunCommandResult               = coretypes.EventRunCommandResult
	EventMoshState                      = coretypes.EventMoshState
	EventAgentForwardingStatus          = coretypes.EventAgentForwardingStatus
	EventTmuxAvailable                  = coretypes.EventTmuxAvailable
)

type FrameKind byte

const (
	FrameKindControl FrameKind = 1
	FrameKindStream  FrameKind = 2
)

const (
	StreamTypeWrite = coretypes.StreamTypeWrite
	StreamTypeData  = coretypes.StreamTypeData
)

type Request struct {
	ID         string          `json:"id"`
	Type       CommandType     `json:"type"`
	SessionID  string          `json:"sessionId,omitempty"`
	EndpointID string          `json:"endpointId,omitempty"`
	JobID      string          `json:"jobId,omitempty"`
	Payload    json.RawMessage `json:"payload"`
}

type Event = coretypes.Event
type StreamFrame = coretypes.StreamFrame
type ConnectPayload = coretypes.ConnectPayload
type LatencyPayload = coretypes.LatencyPayload
type ConnectionHopProgressPayload = coretypes.ConnectionHopProgressPayload
type EnvVar = coretypes.EnvVar
type AWSConnectPayload = coretypes.AWSConnectPayload
type LocalConnectPayload = coretypes.LocalConnectPayload
type ShellIntegrationReinjectPayload = coretypes.ShellIntegrationReinjectPayload
type TerminalAutocompleteCapabilityPayload = coretypes.TerminalAutocompleteCapabilityPayload
type TerminalAutocompleteSnapshotPayload = coretypes.TerminalAutocompleteSnapshotPayload
type TerminalAutocompleteShellStatePayload = coretypes.TerminalAutocompleteShellStatePayload
type TerminalCompletionQueryPayload = coretypes.TerminalCompletionQueryPayload
type TerminalCompletionResultPayload = coretypes.TerminalCompletionResultPayload
type HostMetricsQueryPayload = coretypes.HostMetricsQueryPayload
type HostMetricsResultPayload = coretypes.HostMetricsResultPayload
type RunCommandPayload = coretypes.RunCommandPayload
type RunCommandResultPayload = coretypes.RunCommandResultPayload
type TerminalAutocompleteExecutable = coretypes.TerminalAutocompleteExecutable
type SerialConnectPayload = coretypes.SerialConnectPayload
type SerialListPortsPayload = coretypes.SerialListPortsPayload
type SerialPortSummary = coretypes.SerialPortSummary
type SerialPortsListedPayload = coretypes.SerialPortsListedPayload
type SerialControlPayload = coretypes.SerialControlPayload
type SerialControlCompletedPayload = coretypes.SerialControlCompletedPayload
type SFTPConnectPayload = coretypes.SFTPConnectPayload
type SFTPAttachPayload = coretypes.SFTPAttachPayload
type ContainersConnectPayload = coretypes.ContainersConnectPayload
type TailnetConfigPayload = coretypes.TailnetConfigPayload
type TailnetTestPayload = coretypes.TailnetTestPayload
type TailnetForgetPayload = coretypes.TailnetForgetPayload
type TailnetConfigurePayload = coretypes.TailnetConfigurePayload
type TailnetForwardOpenPayload = coretypes.TailnetForwardOpenPayload
type TailnetForwardClosePayload = coretypes.TailnetForwardClosePayload
type TailnetStatusPayload = coretypes.TailnetStatusPayload
type TailnetForgotPayload = coretypes.TailnetForgotPayload
type TailnetDisconnectPayload = coretypes.TailnetDisconnectPayload
type TailnetSnapshotPayload = coretypes.TailnetSnapshotPayload
type HostKeyProbePayload = coretypes.HostKeyProbePayload
type CertificateInspectPayload = coretypes.CertificateInspectPayload
type CertificateInspectedPayload = coretypes.CertificateInspectedPayload
type PrivateKeyGeneratePayload = coretypes.PrivateKeyGeneratePayload
type PrivateKeyGeneratedPayload = coretypes.PrivateKeyGeneratedPayload
type PrivateKeyInspectPayload = coretypes.PrivateKeyInspectPayload
type PrivateKeyInspectedPayload = coretypes.PrivateKeyInspectedPayload
type AuthorizedKeyInstallPayload = coretypes.AuthorizedKeyInstallPayload
type AuthorizedKeyInstalledPayload = coretypes.AuthorizedKeyInstalledPayload
type KeyboardInteractivePrompt = coretypes.KeyboardInteractivePrompt
type AgentForwardingStatusPayload = coretypes.AgentForwardingStatusPayload
type KeyboardInteractiveChallengePayload = coretypes.KeyboardInteractiveChallengePayload
type KeyboardInteractiveRespondPayload = coretypes.KeyboardInteractiveRespondPayload
type HostKeyTrustChallengePayload = coretypes.HostKeyTrustChallengePayload
type HostKeyTrustRespondPayload = coretypes.HostKeyTrustRespondPayload
type SSHBannerPayload = coretypes.SSHBannerPayload
type ControlSignalPayload = coretypes.ControlSignalPayload
type ResizePayload = coretypes.ResizePayload
type FlowAckPayload = coretypes.FlowAckPayload
type FlowVisibilityPayload = coretypes.FlowVisibilityPayload
type SFTPListPayload = coretypes.SFTPListPayload
type SFTPMkdirPayload = coretypes.SFTPMkdirPayload
type SFTPRenamePayload = coretypes.SFTPRenamePayload
type SFTPChmodPayload = coretypes.SFTPChmodPayload
type SFTPChownPayload = coretypes.SFTPChownPayload
type SFTPListPrincipalsPayload = coretypes.SFTPListPrincipalsPayload
type SFTPDeletePayload = coretypes.SFTPDeletePayload
type SFTPReadFilePayload = coretypes.SFTPReadFilePayload
type SFTPWriteFilePayload = coretypes.SFTPWriteFilePayload
type ContainersInspectPayload = coretypes.ContainersInspectPayload
type ContainersLogsPayload = coretypes.ContainersLogsPayload
type ContainersActionPayload = coretypes.ContainersActionPayload
type ContainersStatsPayload = coretypes.ContainersStatsPayload
type ContainersSearchLogsPayload = coretypes.ContainersSearchLogsPayload
type TransferEndpointPayload = coretypes.TransferEndpointPayload
type TransferItemPayload = coretypes.TransferItemPayload
type SFTPTransferStartPayload = coretypes.SFTPTransferStartPayload
type TransferMetadataPayload = coretypes.TransferMetadataPayload
type TransferFailedItemPayload = coretypes.TransferFailedItemPayload
type PortForwardStartPayload = coretypes.PortForwardStartPayload
type SSMPortForwardStartPayload = coretypes.SSMPortForwardStartPayload
type StatusPayload = coretypes.StatusPayload
type ErrorPayload = coretypes.ErrorPayload
type ClosedPayload = coretypes.ClosedPayload
type MoshStatePayload = coretypes.MoshStatePayload
type TmuxAvailablePayload = coretypes.TmuxAvailablePayload
type TmuxSessionInfo = coretypes.TmuxSessionInfo
type TmuxSplitPanePayload = coretypes.TmuxSplitPanePayload
type TmuxSelectWindowPayload = coretypes.TmuxSelectWindowPayload
type TmuxKillWindowPayload = coretypes.TmuxKillWindowPayload
type TmuxKillSessionPayload = coretypes.TmuxKillSessionPayload
type TmuxRenameWindowPayload = coretypes.TmuxRenameWindowPayload
type TmuxCommandPayload = coretypes.TmuxCommandPayload
type SFTPConnectedPayload = coretypes.SFTPConnectedPayload
type ContainersConnectedPayload = coretypes.ContainersConnectedPayload
type HostKeyProbedPayload = coretypes.HostKeyProbedPayload
type PortForwardStartedPayload = coretypes.PortForwardStartedPayload
type AckPayload = coretypes.AckPayload
type SFTPFileEntry = coretypes.SFTPFileEntry
type SFTPListedPayload = coretypes.SFTPListedPayload
type SFTPFileReadPayload = coretypes.SFTPFileReadPayload
type SFTPPrincipal = coretypes.SFTPPrincipal
type SFTPPrincipalsListedPayload = coretypes.SFTPPrincipalsListedPayload
type SFTPSudoStatusPayload = coretypes.SFTPSudoStatusPayload
type ContainerSummary = coretypes.ContainerSummary
type ContainersListedPayload = coretypes.ContainersListedPayload
type ContainerMountSummary = coretypes.ContainerMountSummary
type ContainerNetworkSummary = coretypes.ContainerNetworkSummary
type ContainerPortBinding = coretypes.ContainerPortBinding
type ContainerPortSummary = coretypes.ContainerPortSummary
type KeyValuePair = coretypes.KeyValuePair
type ContainerDetailsPayload = coretypes.ContainerDetailsPayload
type ContainersLogsResultPayload = coretypes.ContainersLogsResultPayload
type ContainersActionCompletedPayload = coretypes.ContainersActionCompletedPayload
type ContainersStatsPayloadResult = coretypes.ContainersStatsPayloadResult
type ContainersSearchLogsResultPayload = coretypes.ContainersSearchLogsResultPayload
type SFTPTransferProgressPayload = coretypes.SFTPTransferProgressPayload

type Frame struct {
	Kind     FrameKind
	Metadata json.RawMessage
	Payload  []byte
}

const frameHeaderSize = 9

func ReadFrame(r io.Reader) (Frame, error) {
	header := make([]byte, frameHeaderSize)
	if _, err := io.ReadFull(r, header); err != nil {
		return Frame{}, err
	}

	metadataLength := binary.BigEndian.Uint32(header[1:5])
	payloadLength := binary.BigEndian.Uint32(header[5:9])

	metadata := make([]byte, metadataLength)
	if _, err := io.ReadFull(r, metadata); err != nil {
		return Frame{}, err
	}

	payload := make([]byte, payloadLength)
	if _, err := io.ReadFull(r, payload); err != nil {
		return Frame{}, err
	}

	return Frame{
		Kind:     FrameKind(header[0]),
		Metadata: metadata,
		Payload:  payload,
	}, nil
}

func WriteControlFrame(w io.Writer, value any) error {
	metadata, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeFrame(w, FrameKindControl, metadata, nil)
}

func WriteStreamFrame(w io.Writer, metadataValue StreamFrame, payload []byte) error {
	metadata, err := json.Marshal(metadataValue)
	if err != nil {
		return err
	}
	return writeFrame(w, FrameKindStream, metadata, payload)
}

func writeFrame(w io.Writer, kind FrameKind, metadata []byte, payload []byte) error {
	header := make([]byte, frameHeaderSize)
	header[0] = byte(kind)
	binary.BigEndian.PutUint32(header[1:5], uint32(len(metadata)))
	binary.BigEndian.PutUint32(header[5:9], uint32(len(payload)))

	if _, err := w.Write(header); err != nil {
		return err
	}
	if _, err := w.Write(metadata); err != nil {
		return err
	}
	if len(payload) == 0 {
		return nil
	}
	if _, err := w.Write(payload); err != nil {
		return err
	}
	return nil
}

func DecodeControlFrame[T any](frame Frame, target *T) error {
	if frame.Kind != FrameKindControl {
		return fmt.Errorf("expected control frame, got %d", frame.Kind)
	}
	return json.Unmarshal(frame.Metadata, target)
}

func DecodeStreamFrame(frame Frame, target *StreamFrame) error {
	if frame.Kind != FrameKindStream {
		return fmt.Errorf("expected stream frame, got %d", frame.Kind)
	}
	return json.Unmarshal(frame.Metadata, target)
}
