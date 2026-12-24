import { useCallback, useEffect, useRef, useState } from 'react'
import { MatchWebSocketController } from '../lib/matchWebSocketClient'
import type {
  AuxiliaryWebSocketEvent,
  BallRecord,
  BallWebSocketEvent,
  ConnectionStatus,
} from '../types/match'

const DEFAULT_API_BASE_URL =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:5000/api' : undefined)
const DEFAULT_WS_BASE_URL = import.meta.env.VITE_WS_URL || undefined

export interface UseMatchWebSocketOptions {
  matchId: string
  initialSeq: number
  enabled: boolean
  onBallEvent: (event: BallWebSocketEvent) => void
  onAuxiliaryEvent?: (event: AuxiliaryWebSocketEvent) => void
  recoverMissingBalls: (fromSeq: number) => Promise<BallRecord[]>
}

export interface UseMatchWebSocketResult {
  connectionStatus: ConnectionStatus
  lastProcessedSeq: number
  reconnectAttempt: number
  reconnectNow: () => void
  syncProcessedSeq: (seq: number) => void
}

export function useMatchWebSocket({
  matchId,
  initialSeq,
  enabled,
  onBallEvent,
  onAuxiliaryEvent,
  recoverMissingBalls,
}: UseMatchWebSocketOptions): UseMatchWebSocketResult {
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>('disconnected')
  const [lastProcessedSeq, setLastProcessedSeq] = useState(initialSeq)
  const [reconnectAttempt, setReconnectAttempt] = useState(0)

  const controllerRef = useRef<MatchWebSocketController | null>(null)
  const onBallEventRef = useRef(onBallEvent)
  const onAuxiliaryEventRef = useRef(onAuxiliaryEvent)
  const recoverRef = useRef(recoverMissingBalls)

  useEffect(() => {
    onBallEventRef.current = onBallEvent
  }, [onBallEvent])

  useEffect(() => {
    onAuxiliaryEventRef.current = onAuxiliaryEvent
  }, [onAuxiliaryEvent])

  useEffect(() => {
    recoverRef.current = recoverMissingBalls
  }, [recoverMissingBalls])

  useEffect(() => {
    if (!enabled || !matchId) {
      return
    }

    const controller = new MatchWebSocketController({
      matchId,
      initialSeq,
      wsBaseUrl: DEFAULT_WS_BASE_URL,
      apiBaseUrl: DEFAULT_API_BASE_URL,
      onStatusChange(status, attempt) {
        setConnectionStatus(status)
        setReconnectAttempt(attempt)
      },
      onBallEvent(event) {
        setLastProcessedSeq((prev) => (event.seq > prev ? event.seq : prev))
        onBallEventRef.current(event)
      },
      onAuxiliaryEvent(event) {
        onAuxiliaryEventRef.current?.(event)
      },
      recoverMissingBalls(fromSeq) {
        return recoverRef.current(fromSeq)
      },
    })

    controllerRef.current = controller
    controller.connect()

    return () => {
      controllerRef.current = null
      controller.dispose()
    }
  }, [enabled, initialSeq, matchId])

  const reconnectNow = useCallback(() => {
    controllerRef.current?.reconnectNow()
  }, [])

  const syncProcessedSeq = useCallback((seq: number) => {
    controllerRef.current?.advanceProcessedSeq(seq)
    setLastProcessedSeq((prev) => (seq > prev ? seq : prev))
  }, [])

  return {
    connectionStatus: enabled ? connectionStatus : 'disconnected',
    lastProcessedSeq,
    reconnectAttempt,
    reconnectNow,
    syncProcessedSeq,
  }
}
