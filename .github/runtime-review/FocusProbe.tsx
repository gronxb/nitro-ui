import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createStackNavigator, NavigationContainer, useNavigation, type StackNavigationProp } from 'nitro-ui-navigation'
import { Application, TextInput, View, useKeyboardInset, type TextInputRef, type ViewRef } from 'nitro-ui-renderer'
import { Text } from './Text'

type Routes = { Home: undefined; Input: undefined; Cover: undefined }
const Stack = createStackNavigator<Routes>()
let coveredInput: TextInputRef | null = null

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function record(check: string, value: boolean | number) {
  const line = JSON.stringify({ check: check, value: value })
  console.info(`NITRO_RUNTIME ${line}`)
}

function Home() {
  const navigation = useNavigation<StackNavigationProp<Routes>>()
  useEffect(() => {
    const timer = setTimeout(() => navigation.push('Input'), 1800)
    return () => clearTimeout(timer)
  }, [])
  return <View><Text>Opening the input screen</Text></View>
}

function Input() {
  const navigation = useNavigation<StackNavigationProp<Routes>>()
  const primary = useRef<TextInputRef>(null)
  const mount = useRef<ViewRef>(null)
  const keyboard = useKeyboardInset()
  const inset = useRef(0)
  const [stage, setStage] = useState('Autofocus on push')
  useLayoutEffect(() => { inset.current = keyboard }, [keyboard])
  useEffect(() => {
    async function run() {
      await wait(3000)
      const first = primary.current
      const host = mount.current
      if (!first || !host) return
      record('autofocus', first.isFocused)
      record('autofocus.keyboardInset', inset.current)
      await wait(3500)
      first.blur()
      await wait(1000)
      setStage('Focus before attaching')
      const next = Application.createTextInput(false)
      next.setFrame({ x: 8, y: 8, width: 260, height: 48 })
      const immediate = next.focus()
      record('immediate.return', immediate)
      host.appendChild(next)
      await wait(2200)
      record('immediate.focused', next.isFocused)
      record('immediate.keyboardInset', inset.current)
      await wait(3500)
      next.blur()
      host.removeChild(next)
      await wait(700)
      setStage('Blur before attaching')
      const cancelled = Application.createTextInput(false)
      cancelled.setFrame({ x: 8, y: 8, width: 260, height: 48 })
      const request = cancelled.focus()
      const cancelledResult = cancelled.blur()
      record('cancel.focusReturn', request)
      record('cancel.blurReturn', cancelledResult)
      host.appendChild(cancelled)
      await wait(1400)
      record('cancel.focused', cancelled.isFocused)
      record('cancel.keyboardInset', inset.current)
      await wait(3500)
      setStage('Focus a detached, previously mounted input')
      host.removeChild(cancelled)
      const reused = cancelled.focus()
      record('reused.return', reused)
      host.appendChild(cancelled)
      await wait(1200)
      record('reused.focused', cancelled.isFocused)
      host.removeChild(cancelled)
      coveredInput = first
      setStage('Return to the input screen')
      navigation.push('Cover')
    }
    void run()
  }, [])
  const initial = { autoFocus: true }
  return <View layout={{ flex: 1, padding: 20 }}><Text>{stage}</Text>
    <TextInput {...initial} ref={primary} placeholder="Focus check" layout={{ height: 50 }} />
    <View ref={mount} layout={{ height: 80 }} />
    <Text>Keyboard inset {keyboard}</Text>
  </View>
}

function Cover() {
  const navigation = useNavigation<StackNavigationProp<Routes>>()
  useEffect(() => {
    async function run() {
      await wait(1800)
      const input = coveredInput
      if (!input) return
      const result = input.focus()
      record('covered.return', result)
      await wait(800)
      record('covered.focused', input.isFocused)
      await wait(1800)
      navigation.goBack()
      await wait(1600)
      record('uncovered.focused', input.isFocused)
      record('complete', true)
      coveredInput = null
    }
    void run()
  }, [])
  return <View layout={{ flex: 1, padding: 20 }}><Text>Covering the input screen</Text></View>
}

export function App({ onReady }: { onReady: () => void }) {
  useLayoutEffect(onReady, [onReady])
  return <NavigationContainer><Stack.Navigator initialRouteName="Home">
    <Stack.Screen name="Home" component={Home} />
    <Stack.Screen name="Input" component={Input} />
    <Stack.Screen name="Cover" component={Cover} />
  </Stack.Navigator></NavigationContainer>
}
